"""The walker's gym on the GPU (gym/WALK_DESIGN.md): thousands of walkers (gym/mujoco/walker_hip.xml, js/mjbody.ts
MjBody.WALKER_HIP) stepped at once with MuJoCo Warp, everything else in torch. No reference motion anywhere: the action is
an absolute PD target around the one neutral standing pose, plus a stiffness for each group of joints.

Milestone 2 of the design: stages 0-2 (stand with the assist; walk with the assist and a forward pull, both eased off;
walk alone at every commanded speed and turn), the fixed clock (§4.3), plain torque clamps (no MTG yet), a flat floor.

    env = WalkGpuEnv(n=16384)
    obs = env.reset()                          # [N, OBS] on the GPU
    obs, rew, done, info = env.step(act)       # act [N, ACT] in -1..1; episodes restart themselves
    env.obs_mirror(obs), env.act_mirror(act)   # the left/right mirror of an observation, an action (bodygym/mirror.py)

The body is y up, forward -z, its left on -x. The heading frame is the pelvis's yaw alone. 60 decisions a second, 4
physics steps of 1/240 s each, captured as one CUDA graph."""
import json
import math
import re
import os
import subprocess

import mujoco
import numpy as np
import torch
import warp as wp
import mujoco_warp as mjw

from .mjgpu import qmul, qconj, qrot, rotvec, from_rotvec, yaw_quat
from .mirror import Layout, JointMap
from .terrain import Terrain, KINDS, LEVELS, HALF, START, SCAN_X, SCAN_F

HERE = os.path.dirname(os.path.abspath(__file__))
GYM = os.path.normpath(os.path.join(HERE, '..'))
ROOT = os.path.normpath(os.path.join(GYM, '..'))
STEP = 1 / 240
SUB = 4                 # physics steps per decision (60 Hz)
DT = STEP * SUB
G = 9.81
EP_LEN = 1200           # decisions in an episode (20 s)
LIFT = 0.7              # getting up: the most help, of the body's weight, upward at the chest
GETUP_LEN = 590         # getting up (stage 13): 9.8 s, the first 1.3-1.8 limp
FILT = 0.03             # the action's low-pass filter, its time constant (s)
GROUPS = ['legL', 'legR', 'trunk', 'armL', 'armR']  # the stiffness groups
ROT6 = (1, -1, -1, -1, 1, 1)  # a rotation's first two matrix columns under the mirror (mirror.py Layout.rot6)
# the reward's weights (§4.2). energy: its full weight, reached as env.energy_k goes 0 to 1 (the trainer's ramp)
W = dict(height=1.0, vel=1.0, vel_fine=1.0, turn=0.5, alive=0.2, upright=0.2, slip=0.3, clear=0.2, clock=0.5, smooth=0.05, limits=0.1, energy=0.6, head=0.1, angmom=0.1, support=0.2, level=0.5,
         legs=0.3, pose=0.5, aim_wide=0.5, aim=0.5, aim_fine=1.0, shoulder_wide=1.0, shoulder=2.0, forend=1.0, hit=4.0, miss=3.0, unasked=3.0, on_target=0.5, trig=0.6, sight_far=2.0, sight_wide=1.0, sight=1.5, gaze=0.3, lean=1.0, twist=4.0, arch=6.0, fall=10.0, stuck=10.0)
# the posture (stage 7): a ball joint turned further from the neutral pose than this (rad) costs the excess squared.
# The upper arms (not while holding the gun up), the spine and the chest (more room while aiming: the trunk turns to aim)
TWIST = math.pi / 2  # (the most an upper arm turns about its own length before it costs, rad)
POSE_FREE = dict(uarm=0.5, trunk=0.25, trunk_armed=0.7)
# stuck (stage 7, the terrain tiles but the flat): every STUCK_T decisions (6 s), under a tenth of the way told since then (1 m or more)
# covered ends the episode as a fall does (standing at the foot of a flight was safer than trying it)
STUCK_T = 360
# the rifle shouldered (stage 8): two points of the rifle (gun frame: the stock 15 cm behind the grip, the forend 30 cm
# ahead of it) where the game's rifle animations hold them in the chest's frame (gym/runs/clips/rifle.json, aiming
# frames: the same there in every frame), the stock in the shoulder's pocket, the bore along the chest's forward
STOCK = ((0.0, 0.0, 0.15), (0.1175, 0.2186, -0.0007))
FOREND = ((0.0, 0.0, -0.30), (0.1239, 0.2145, -0.4506))
# the arms of that hold (the clip's joint values, the upper arms' turned back half a turn about their length: the walker's
# forearm is set half a turn round, js/mjbody.ts armRoll; the same in every aiming frame): stage 8 starts most rifle carriers in
# it, as walk9 at first, from the hip carry, closed only 6 of 59 cm in 30 min (the hold is the arms raised ~145 degrees)
SHOULDERED = dict(uarmL=(0.6657, 0.6709, -0.3249, 0.0336), farmL_x=(-0.0895,), uarmR=(0.9513, 0.0944, 0.2574, 0.1411), farmR_x=(-2.2944,))
# the pistol in both hands (stage 9), as the game's pistol animations hold it (gym/runs/clips/pistol.json, aiming frames):
# its grip and muzzle in the chest's frame (out in front at shoulder height), the arms of that hold, the left palm on
# the pistol's support point (a second connect equality)
PGRIP = ((0.0, 0.0, 0.0), (0.0188, 0.2355, -0.4627))
PMUZZLE = ((0.0, 0.0, -0.17), (0.0242, 0.2279, -0.6324))
PISTOL_HOLD = dict(uarmL=(0.7790, 0.5482, -0.2925, -0.0843), farmL_x=(-0.683,), uarmR=(0.8087, 0.5139, 0.2749, 0.0799), farmR_x=(-0.8725,))
# shooting (stage 9): the last action number is the trigger (above 0: fire, when the gun has cycled). A shot is a hit
# when the bore is within the tolerance told (the angle the target covers: 0.02-0.2 rad, a 25 cm target at 12 to 1.2 m)
# of the aim; it kicks the gun back along the bore and its muzzle up (as js/mjsuspect.js recoil: the gun's recoil x 3
# "degrees", x 0.9 / 40 N s back and x 0.12 / 40 N m s up), over one decision.
GAP = dict(rifle=6, pistol=8)             # decisions between shots (600 and 450 a minute)
# the sights (stage 10): while a shot is asked for, the right eye (EYE, the neck's frame) on the gun's sight line: the
# line SIGHT[0] m above the bore, the eye between SIGHT[1] and SIGHT[2] m behind the grip along it (a cheek on the
# stock; a pistol at arm's length). The game's holds carry both guns 29 cm under the eye, so the gun may come up from
# its hold by RAISE m with no loss of the hold's reward. KICK: a shot's impulse (N s) per unit of the game's recoil
# (rifle 1.8 -> 4 N s, about a 5.56 mm; pistol 1.5 -> 3.3; before stage 10 3/40, the game's own scale: 0.14 N s);
# KICK_UP: the part of it turning the muzzle up (N m s per N s).
EYE = (0.03, 0.2, -0.095)
SIGHT = dict(rifle=(0.06, 0.0, 0.25), pistol=(0.03, 0.25, 0.70))
RAISE, INWARD = dict(rifle=0.16, pistol=0.28), 0.06   # (and INWARD m toward the body's middle, under the eye)
KICK0, KICK, KICK_UP = 3 / 40, 2.2, 0.06
# the aim as the walker sees it (stage 10): the target's direction it is told is off the true one by BLUR[1] rad (1
# sigma, each of two axes) with the eye far from the sight line, BLUR[0] with the eye on it (in between by the eye's
# distance: 1 - exp(-(d / BLUR_D)^2)); the error drifts (BLUR_T s) and is drawn afresh with each new aim, so a few
# frames do not average it away. The sigma is an input. Hits and rewards go by the true direction.
LEAN = 0.40  # rad: the chest's sideways tilt (about the way it faces) at lean 1; the lean command -1 (left) to 1 (right)
RECOVER = 12  # decisions after a shot in which the gun's pose rewards are no lower than just before it (the kick's own disturbance costs nothing: at a real kick the walker otherwise stopped firing)
BLUR, BLUR_D, BLUR_T = (0.005, 0.10), 0.10, 1.5
RECOIL = dict(rifle=(0.7, 7.0), pistol=(0.9, 6.0))   # (as mjgpu.py RECOIL: the game's guns of each class)
TOL = (0.02, 0.2)
# (each walker's own tolerance level, 0 to 1: at 0 the tolerance told is 5 x the one drawn (to 0.6 rad at most), at 1 the
# one drawn; up 0.05 an aim it hit, down 0.02 one it didn't. With the drawn tolerances from the start walk10 hit 2% of
# its shots, the aim 28 degrees off, and learned to stop firing)
TOL_EASY, TOL_MAX = 5.0, 0.6
# the leg parts for the legs' overlap cost: (body, segment ends in its frame, radius); the foot's three geoms as one capsule
LEGSEG = [('thigh', (0, 0, 0), (0, -0.44, 0), 0.07), ('shin', (0, 0, 0), (0, -0.36, 0), 0.052), ('foot', (0, -0.01, 0.04), (0, -0.01, -0.14), 0.04)]
# the stance (crouching): the pelvis's height above the ground under it, told as a depth 0 (walking height) to 1 (deep)
H_WALK, H_DEEP, H_BAND = 0.90, 0.38, 0.03   # (target = H_WALK - H_DEEP x depth; within ±H_BAND counts as on it)
EFFORT = 0.3            # the energy term's activation part: 0.3 x the mean over joints of (torque / its limit)^2
# the stages (§6): commands, the assist (up and upright on the pelvis) and the pull (toward the commanded velocity)
STAGES = [dict(name='stand', vmin=0.0, vmax=0.0, side=0.0, turn=0.0, still=1.0, pull=0.0, dr=False),
          dict(name='walk, helped', vmin=0.4, vmax=1.2, side=0.0, turn=0.0, still=0.0, pull=1.0, dr=False),
          dict(name='walk, alone', vmin=0.0, vmax=1.8, side=0.3, turn=1.0, still=0.1, pull=0.0, dr=True),
          # (the design's stage 4: the terrain tiles, each walker kept heading across its tile by a steering command)
          dict(name='terrain', vmin=0.4, vmax=1.2, side=0.0, turn=0.0, still=0.05, pull=0.0, dr=True, terrain=True),
          # (crouching on the terrain: half the commands a depth, uniform 0-1; the top speed halved at the deepest)
          dict(name='crouch', vmin=0.3, vmax=1.2, side=0.0, turn=0.0, still=0.1, pull=0.0, dr=True, terrain=True, crouch=0.5),
          # (stage 5 (the design's): pushed now and then, on the terrain, crouching too: a shove of up to push m/s to the
          # whole body (each walker's own share of it, rising as it copes), on the pelvis or the chest, from any side, over
          # 0.05-0.2 s, every 2-6 s)
          dict(name='pushed', vmin=0.3, vmax=1.2, side=0.0, turn=0.0, still=0.15, pull=0.0, dr=True, terrain=True, crouch=0.5, push=1.5),
          # (moving any way: a velocity in any direction of the heading frame, inside an ellipse 1.2 m/s ahead, 0.8 back,
          # 0.6 to the side (half the time near straight ahead), and a turn rate of its own: on the flat tiles told,
          # +-turn; on the others the steering's, holding the facing that sends the walker across. Pushes and crouching as
          # stage 5; a tenth of the commands a turn on the spot)
          dict(name='any way', vmin=0.15, vmax=1.2, vback=0.8, vside=0.6, side=0.0, turn=1.5, spin=0.1, still=0.1, pull=0.0, dr=True, terrain=True, crouch=0.5, push=1.5, omni=True),
          # (armed: as stage 6, and half the walkers carry the rifle (2.5-5 kg) in both hands, aimed at a target direction
          # that jumps every 0.5-3 s (fixed in the world: turning moves it in the walker's view); the posture cost, the
          # stuck rule, half-strength pushes on the stairs)
          dict(name='armed', vmin=0.15, vmax=1.2, vback=0.8, vside=0.6, side=0.0, turn=1.5, spin=0.1, still=0.1, pull=0.0, dr=True, terrain=True, crouch=0.5, push=1.5, omni=True,
               armed=0.5, pose=True, stuck=True),
          # 8: the rifle shouldered (as stage 7, the rifle's stock and forend rewarded for sitting where the game's rifle
          # animations hold them, against the chest)
          dict(name='shouldered', vmin=0.15, vmax=1.2, vback=0.8, vside=0.6, side=0.0, turn=1.5, spin=0.1, still=0.1, pull=0.0, dr=True, terrain=True, crouch=0.5, push=1.5, omni=True,
               armed=0.5, pose=True, stuck=True, shoulder=True),
          # 9: shooting (as stage 8; the pistol in both hands, held as the game's animations hold it; a shot asked for
          # most of the time, with how close it must be; the trigger; recoil; aims held 1-5 s)
          dict(name='shooting', vmin=0.15, vmax=1.2, vback=0.8, vside=0.6, side=0.0, turn=1.5, spin=0.1, still=0.1, pull=0.0, dr=True, terrain=True, crouch=0.5, push=1.5, omni=True,
               armed=0.5, pose=True, stuck=True, shoulder=True, shoot=True),
          # 10: sights (as stage 9; the eye on the sight line while a shot is asked for; the aim it is told unsure, less
          # so with the eye on the sights, and how unsure an input; the kick a real gun's: env.kick, the trainer's ramp)
          dict(name='sights', vmin=0.15, vmax=1.2, vback=0.8, vside=0.6, side=0.0, turn=1.5, spin=0.1, still=0.1, pull=0.0, dr=True, terrain=True, crouch=0.5, push=1.5, omni=True,
               armed=0.5, pose=True, stuck=True, shoulder=True, shoot=True, sights=True),
          # 11: leaning (as stage 10; three walkers in ten told a lean, the chest tilted sideways up to LEAN either way;
          # the crouch won back: walker-m8a to m10a no longer crouched, the legs' overlap cost and the trunk's posture
          # cost having outweighed the height reward: here the trunk's free room grows with the depth and the lean, and
          # the height reward with the depth)
          dict(name='leaning', vmin=0.03, vmax=1.2, vback=0.8, vside=0.6, side=0.0, turn=1.5, spin=0.1, still=0.2, pull=0.0, dr=True, terrain=True, crouch=0.5, push=1.5, omni=True,
               armed=0.5, pose=True, stuck=True, shoulder=True, shoot=True, sights=True, lean=0.3, twist=True, arch=True, leave=True, dry=True),
          # the ready input (the game's word that shots may come): off, an armed walker carries its gun lowered (the bore 45
          # degrees down ahead of it: a low ready), told no aim and no kick to expect, and no shot is asked for; on, as before.
          # Off for 35% of the armed at a time, switching every 2-6 s
          dict(name='ready', vmin=0.03, vmax=1.2, vback=0.8, vside=0.6, side=0.0, turn=1.5, spin=0.1, still=0.2, pull=0.0, dr=True, terrain=True, crouch=0.5, push=1.5, omni=True,
               armed=0.5, pose=True, stuck=True, shoulder=True, shoot=True, sights=True, lean=0.3, twist=True, arch=True, leave=True, dry=True, ready=0.35),
          # 13: getting up, a model of its own (the game switches to it when the body is down and back to the walker once
          # it stands): on the flat, unarmed, each start a limp body dropped any way up from 1.05-1.25 m and left 1.3-1.8 s to
          # come to rest (one start in ten standing); no fall ends an episode (8 s); the reward: the head and the pelvis
          # up, the chest and the pelvis upright, and once standing, still
          dict(name='get up', vmin=0.0, vmax=0.0, side=0.0, turn=0.0, still=1.0, pull=0.0, dr=True, terrain=False, getup=True, twist=True, pose=True, hip=True, weak=0.5)]
# 14: the walker on the hip body (js/mjbody.ts WALKER_HIP: the hip three hinges with a person's ranges, the ankle 20
# degrees up), as stage 12, seen and driven as the ball-hip walker was (hipcompat), so walk24 carries over
STAGES.append(dict(STAGES[12], name='new body', hip=True, hipcompat=True))
# 15, 16: the same two on a body whose back, neck and shoulders stop where a person's do (STOPS): getting up, walking
STAGES.append(dict(STAGES[13], name='get up, stops', stops=True))
STAGES.append(dict(STAGES[14], name='new body, stops', stops=True))
# 17: getting up tired. The forearms and hands touch the body and the legs (a hand on a knee, an elbow on a thigh: they
# passed through), and a tiredness told (0-1; the expected-recoil input, unused here): tired, the work its motors do costs
# (TIRED_W a joule of positive work) and holding torque costs twice as much again, so a slower rise that spends less pays.
# getup10 spent 4,500 J on a rise that needs about 590.
STAGES.append(dict(STAGES[15], name='get up, tired', armtouch=True, tired=True, armstops=True))
TIRED_W = 0.4
# 18: a rise by the front. getup12 still rose from its back as a crab does: the hips lifted with the chest facing the sky and
# the hands behind them. Here that costs (FRONT: the pelvis off the floor while the chest's front points up or the hands are
# behind the hips), so from the back it has to sit up or roll over first; and tired, a hand at its own knee while the body is
# part way up pays (KNEE), the hands-on-knees push
STAGES.append(dict(STAGES[17], name='get up, front', front=True))
FRONT, KNEE = 4.0, 0.5
# 19: picking up, a command of the walker's (on the body with the stops, stage 16, and the arm's, armstops). An unarmed walker
# is now and then told to stand and given a point (an item: on the ground 6 times in 10, else up to 1.1 m above it, 0.25-0.6 m
# from the pelvis, mostly to the reaching hand's side) and a hand: four inputs, the point in the heading frame from the
# pelvis and the hand (-1 left, 1 right; 0: none). The palm within PICK_R of the point for PICK_T decisions picks it up (the
# game takes the item into the hand); 4-6 s to do it. While asked, the stance's height, the upright chest, the level head, the
# trunk's and that arm's posture are free and the palm's distance costs; the fall rule gives way (the head down to 0.4 m,
# the chest past level) while asked and 1.5 s after, to stand again
STAGES.append(dict(STAGES[16], name='pick up', armstops=True, pick=True))
PICK_R, PICK_T, PICK_STAY, PICK_HIGH, PICK_LOW0 = 0.06, 12, 0.15, 0.75, 0.22
# (walk28 on) the shoulder kept within the arm's reach of the item, ARM_REACH m: walk27 stopped at its deepest crouch told (the pelvis
# at 0.47 m, the trunk upright) with the palm 16 cm above every item under 20 cm, however near. And a pistol picked up: half of
# the items the right hand picks up are a pistol in that hand from then on, the arms where they were; the left hand is fixed
# to it (the two-hand hold) once the walker has brought the palm within DRAW_R of the pistol's support point (PSUP, in the
# pistol's frame: walker_hip.xml psupport). Before, an armed walker always began in the hold, and one handed a pistol at a
# table held its left arm out and never brought the gun up (demovideo: 0 shots).
ARM_REACH, DRAW_R, PSUP = 0.6, 0.05, (-0.032, -0.065, -0.03)
# (walk29 on) the head turned to what the walker is about: the item while asked to pick up; else the aim's target, armed; else
# the way it is told to move (over 0.2 m/s). A bonus, LOOK at most: the direction is kept within LOOK_YAW either side of the
# heading and LOOK_PITCH up or down (a neck's reach: walking backwards it looks over its shoulder, not behind it).
LOOK, LOOK_YAW, LOOK_PITCH = 1.5, 1.0, 0.9  # (0.4 to walk32: the head stayed 40 degrees off, the unarmed walking ahead looked 17 degrees up)
# The unarmed, each decision, where a pick-up can hand them a pistol: about what the armed get for holding one (the gun's terms, 6.5 a
# decision with no shot asked, 10.7 with). Without it being armed was worth 7 a decision more for the rest of the run, so a pick-up
# was worth far more than its 20, and the unarmed walked crouched and slow, ready for one: told 0.8 m/s, 0.65 before pistols were
# handed out (walk27), 0.46 after (walk28), and 0.44-0.47 at every speed told from 0.8 up through walk31 and walk32.
UNARMED = 0.0  # (7 in walk33: the unarmed no faster, 0.50 m/s told 0.8, and with nothing to gain they stopped picking up from low down: the ground 74% to 5%, 15-50 cm 95% to 49%)
# 20: getting up with a dead limb (as stage 18; four drops in ten have a hurt limb, and half of those limbs have no
# strength at all: told as 2 on that limb's input). getup13, trained down to 25%, stood 78% of the time with an arm dead
# and never with a leg dead. Up is still up: on one leg, the dead one hanging
STAGES.append(dict(STAGES[18], name='get up, dead limb', dead=True))
# 21: the trigger a choice (walkppo.py Agent.bern): the last action number is the logit of pulling, and the env takes it as pulled
# (+1) or not (-1), the previous one seen the same. Before, a mean held within 0.5 of the threshold with noise of 0.25 on
# it: the noise did part of the firing in training (0.36 unasked shots a second there, none in the tools, which have no
# noise), and walk27 without it fired a third of walk26f's shots standing with the rifle, hitting 97% of them.
STAGES.append(dict(STAGES[19], name='pick up, the trigger a choice', trigp=True))
# 22: a jog (jog: its top speed, m/s). On the flat tiles 6 commands in 10 are straight ahead at JOG0 to the top speed, as far up
# as jog_level has come (a tenth of the way each time the joggers hold 8 parts in 10 of the speed told), no crouch, no lean, a
# turn of 0.5 rad/s at most. The clock: each foot down 0.6 of the stride at JOG0 and under, 0.35 at 2.5 m/s (under half: both
# feet off the ground between steps, a run by its definition), the stride quicker (1.38 Hz at 2.5 m/s). Past JOG0 the pelvis's
# height band, the free arms' swing and the trunk's lean have more room. The armed carry the gun lowered over 1.8 m/s, no
# shot asked for.
JOG0 = 1.2
STAGES.append(dict(STAGES[21], name='jog', jog=2.5))
# 23: reaching nearby, in place of picking up from anywhere (the low items, which need the crouch, are another model's): a hand
# told to a point within the arm's reach with no crouch, of two kinds. On the body (pick_body): fixed to the pelvis or the chest
# and carried with it (a holster on the hip or the thigh, a pouch on the belt or the chest, the small of the back); nothing else
# told changes, so it is done at a walk, 2-4 s for it. In the world, as before but 0.5 m up or more: told to stand. The unarmed
# are asked either, with either hand; a pistol's holder a point on the body with the left hand, which is let go of the gun
# when asked and brought back to it after (the hands joined as after a pick-up). A point reached by an unarmed right hand is a
# pistol in it half the time, as before: the draw from a holster.
STAGES.append(dict(STAGES[22], name='reach nearby', near=True))
# (walk35 on, this stage) Asked and walking were scored against each other. The palm's distance cost about 5 a decision until the
# point was reached, and walking at the speed told is worth about 1: half a second sooner at a point was worth two and a half
# seconds of walking, and nothing says when a request comes, so the unarmed kept slow and ready (told 0.8 m/s: 0.46-0.55;
# 0.74 after 20 minutes with nothing asked). Now the palm's way to the point is paid as it is covered, REACH_PAY a metre, and
# its distance costs nothing: the further off it starts the more there is to earn, so nothing is gained by waiting near.
# A pistol's holder asked to reach lost a third of the gun's terms with the hand off it (the aim, one-handed: 4.35 to 2.72 a
# decision) and did neither: while asked, those terms are paid no lower than they stood when asked.
# And the point on the body counts as reached from REACH_R0 off at first, 1 cm nearer each time half of the last 2,000 are
# reached, down to PICK_R (walk34, at PICK_R from the start: 7% reached, the palm 8-15 cm off).
# 24: grabbing, an expert of its own (the walking and shooting model is not asked to: every run that taught both cost one of
# them; a student copies each expert where it is the one to ask). Every reach is done standing: the points in the world from
# the ground up, as stages 19-22 had them, and the points on the body, the walker told to stand for those too. All of the
# unarmed are asked, and again 2-5 s after each; they are walking as told when asked, so it learns to stop from a walk. No jog.
# STAGES.append is below, after stage 23's constants.
# (walk36 on) The hand's way back to the pistol after a reach is paid the same way. Its distance from the gun cost 4 a metre each
# decision until they joined, as after a pick-up: about 90 a metre of the way out, against the 60 paid for going, so a
# pistol's holder asked to reach kept its hand where it was (walk34, walk35: none reached, the palm not moved in 2 s).
# And the radius comes down by the unarmed's reaches alone (the armed's misses held walk35's at 14 cm).
REACH_PAY, REACH_R0 = 60.0, 0.15
# It is a general reach, of the unarmed alone: nobody holds a gun and no item picked up is one (take). A rifle's or a pistol's
# holder's reaches and reloads are to be tuned from it later, experts of their own.
STAGES.append(dict(STAGES[23], name='grab', grab=True, often=True, jog=0, armed=0.0, take=False))
# 25: every expert's situation in one place, for the student (bodygym/walkdistill.py): stage 24's reaches, asked as seldom as
# stage 22 asked, and the jog.
STAGES.append(dict(STAGES[24], name='all', often=False, jog=2.5, armed=0.5, take=True))  # (the armed are asked nothing: no expert reaches with a gun held)
# 26: cover, an expert of its own: armed, standing where it is, behind something a threat is on the far side of. The game says
# when (a shot asked for: out far enough to shoot; none: back behind it) and gives a lean and a crouch to start from; the
# model sees where the cover is and trims them: to hit showing as little of itself as it can, and to show nothing when hidden.
# The cover is a thin wall across the line to the threat, 0.4-0.9 m ahead of where the walker stood when the aim was given
# (drawn, not felt): a corner (the wall ends 5-35 cm to one side of the pelvis; it shoots past the edge) or a low wall
# (1.15-1.4 m high; it shoots over). 8 in 10 aims have one. The threat is 6-20 m off along the aim. What it sees, 5 numbers:
# the corner's open side (-1 left, 1 right; 0 none), low wall (1), the edge's place to the side of the pelvis now (m, along
# the wall), the wall's distance ahead of the pelvis now (m), the low wall's height (m). Scored (COVER): what the threat can
# see of it (the head 3, the chest 3, the pelvis 2, each shoulder, elbow, hand, knee and foot 1, of 18): x hide with no
# shot asked, x peek with one; a shot asked and the muzzle or the head behind the cover: blocked, a cost, and a shot fired
# then is a miss. The lean and crouch told: toward the open side while a shot is asked, none hidden; behind a low wall the
# crouch that puts the eyes just over it, or the head under it, each off by up to 0.15 either way (so told is not right).
# (cover1, 120 min from walk32: nothing learned. At a corner it never came out (clear to shoot 0%): the edge was up to 35 cm past
# the pelvis and it is told to stand, the lean told its only way out; behind the low wall it shot (98% clear) and did not get
# down (19% seen hidden). The lean and crouch told were scored as tightly as ever and outweighed what the threat saw.
# From cover2: the corner's edge 0-15 cm past the pelvis; the low wall 1.0-1.3 m; behind cover the lean told is free within
# 0.2 rad and the height within 15 cm, and shuffling is free of the fine speed term; what is seen costs twice as much)
# (cover2: little learned again, and the scoring was not why: a clear line paid 2.7 a decision more than a blocked one. The
# cover could not be used. A corner's edge 0-15 cm past the pelvis's middle leaves the near shoulder, arm and leg showing
# however it stands (19% seen hidden), and cover1's 5-35 cm was past a lean's reach from planted feet (the head moves 27 cm
# at the full lean). The low wall's 1.0-1.3 m is under the head at the deepest crouch (1.27 m), and bending under it is what
# the posture terms forbid. From cover3: the edge 22-30 cm out, a body's half width, and the walker free to step within
# 0.4 m of where it stood (a peek is a lean and a half step); the low wall 1.3-1.5 m, hidden at the crouch and shooting
# stood up; a shot asked or not for 3-6 s at a time, not 1-3)
# (cover3: the low wall learned (seen hidden 14%, clear to shoot 82% of the time a shot is asked); at a corner it hides (3%
# seen) and stays: clear to shoot 10%, 8 cm from where it stood, though clear paid 2.7 a decision more than blocked. Nothing
# paid the first centimetres out, and they cost: more of it seen before the head and muzzle are past the edge. From cover4,
# far: a shot asked and blocked costs by how far the head or the muzzle, whichever is further, has to go to be clear, 10 a m)
COVER = dict(hide=8.0, peek=4.0, blocked=3.0, lean_free=0.2, h_free=0.12, room=0.4, far=10.0)
STAGES.append(dict(STAGES[21], name='cover', cover=True, armed=1.0, still=1.0))
# 27: running, an expert of its own, unarmed (the walking expert stays one: 0.75 of 0.8 m/s, and no walker here has held
# more than about 1.05 m/s without falling, armed or not, since walk26f: unarmed1 and unarmed2 fell every 20 s told 1.2).
# The jog stage stretched the walk upward under the walk's own terms. Here 9 in 10 commands on the flat are a run straight
# ahead, to 3 m/s as the level comes; a runner is paid RUN for each part of the speed told it makes (a straight slope: the
# walk's speed terms pay nothing 0.5 m/s short, so there was nothing to climb toward), and the terms that hold a walk still
# are eased the faster it is told (jf, 0 at 1.2 m/s to 1 at 2.5): half the energy's cost and the level head's, 7 parts in 10
# of the head's steadiness. The level goes up when the runners hold 0.7 of the speed told.
# (The legs as they are: hip and knee 131 N m, ankle 105, a 74 kg body: 1.8 and 1.4 N m a kg, about what walking takes; a
# person's jog takes 2-2.5 at the ankle. unarmed2 at 1.5 m/s asked the hip for its limit 19% of the time, the knee and ankle
# for a quarter of theirs. If the run stops short with the ankle at its limit, the body wants stronger legs.)
RUN = 2.0
# (reach4's clips: a hand brought to the far hip or the chest goes through the trunk, the arms colliding with nothing. In the
# stage that only grabs, from reach5: the forearms' and hands' depth inside the body costs, INSIDE a metre summed over five
# points an arm, asked or not (_arm_inside))
INSIDE, INSIDE_FREE = 30.0, 0.03
# Stage 31's armed: the left hand let off the gun for a reach (a rifle's from the forend, a pistol's from the grip) and brought
# back when it ends, as the pistol's was from stage 23; asked: the chest (a rig's pouches), the pelvis (a belt's), the gun's own
# magazine well (RMAG, PMAG, in the gun's frame: a reload is pouch then well), a point in the world at 0.9-1.15 m (a door's handle)
RSUP, RMAG, PMAG = (-0.01, -0.028, -0.39), (0.0, -0.12, -0.10), (0.0, -0.10, 0.0)
# Any rifle (a key, guns; stages 37-39): the rifle's own measures are each walker's, drawn anew every episode across the
# game's rifles, and two of them told (two inputs after the strengths', zero for the rifle every stage before had, and for
# a pistol's holder and the unarmed): the butt's distance behind the gun's origin (the receiver's rear on the bore; STOCK's
# 0.15: the stock point and the sight line's stretch move with it) and the support point's ahead of it (RSUP's 0.39: the
# site the left palm is joined to, each world's own site_pos). The magazine well's place is drawn too; it is told as any
# reach is. The rear hand is not asked anything: the gun is a part of the right hand (the grip 4 cm ahead of the origin
# and 8 below, as the game's guns have it). KV47: the game's ak (assets/models/parts/ak: the wooden stock's butt, the
# support and the magazine from its index.json and its files' extents; the handle on the right, 8.5 cm of travel).
# The general gun (the same key, from armed5 on; seven inputs, the first two as above): a gun is its numbers, a rifle's and a
# pistol's alike, each walker's own every episode. The firing hand's place on it (grip: m further forward along the gun and
# m lower than the model's; the gun's body moved in the hand, each world's own body_pos); the support point (a rifle's
# ahead of the origin and below the bore; a pistol's, psup, in its frame); the sight line's height over the bore (sight,
# added to SIGHT's); the butt (the stocked alone: a gun with none is held out, the pistol's hold); its mass (told now;
# drawn as before). Told, times ten and zero at the model's own: the butt, the support ahead, the grip forward, the grip
# lower, the support's height, the sight's height; and the mass over its class's (3.5 kg, 1 kg) less one.
# Not yet: an unstocked gun with its support far forward (a stockless SMG: the pistol's hold is at arm's length), the
# barrel's length (recoil's lever), the gun's turn in the hand.
GUNS = dict(butt=(0.13, 0.30), sup=(0.25, 0.42), magy=(-0.20, -0.08), magz=(0.05, 0.25), gripf=(-0.03, 0.08), gripd=(-0.02, 0.03), supy=(-0.06, -0.01),
            psupz=(0.0, 0.10), psupy=(-0.08, -0.03), sight=(-0.02, 0.04), psight=(-0.01, 0.02))
MAGC, MAGLIP = (0.0, -0.125, -0.235), (0.0, -0.012, -0.158)  # (the KV-47's magazine in the gun's frame: its middle, where a hand holds it; its front lip, which it rocks about)
KV47 = dict(butt=0.25, sup=0.309, mag=(0.0, -0.13, -0.22), handle=(0.0255, 0.011, -0.232), travel=0.085, muzzle=0.54)
LEG_HIP, LEG_KNEE, LEG_ANKLE = 230.0, 250.0, 230.0  # (the game's body: 150, 150, 120; times the strength drawn, 0.875 at the mean)
# (reach5 stands with its chest 41 degrees forward, asked or not (walk32 unarmed: -4), and reaches a point at 0.9-1.1 m
# with it 39 forward, one on the ground 76: the upright chest's term is 0.2, the pose's a square of a small angle, and
# a hand is nearer everything from a stoop. And a crouch was told with every item under 0.75 m. From reach6, in the stage
# that only grabs: the chest's tilt from upright costs HUNCH a radian past what is free: 10 degrees; 17 for a point on
# the pelvis; for an item in the world 15 at 0.9 m up or more, to 66 at 0.45 m or less; through the grace after a request
# what it had, running out. And no crouch is told with an item 0.6 m up or more (it stands, and bends))
HUNCH, GRAB_HIGH = 4.0, 0.6
# 28: cover, made again (cover4: clear to shoot at a corner 50% open right, 32% open left, the low wall 84%, but the muzzle
# through the wall's plane a third of the time, which counted as clear: 28%, 11% and 39% with it on its own side; and it
# moved 8-11 cm, never stepping). What stage 26 had wrong, a second planner's reading, checked: it was told to stand still
# and nothing asked a step, the head 26-35 cm from clear; the cover was put where it stood at every new aim; what was past
# the wall's plane counted as seen; the gun's terms were paid in full aiming at the wall. Here ('post'):
#   the cover stands where it is put for the whole run; the threat stays; 3 corners in 10 begin out at the peek;
#   the game tells a place to stand, hidden (where it began) or out (past the corner's edge), as the walk's own commands:
#     the speed and the turn toward it (_cover_tell), standing told within 5 cm; a shot asked and not, turn about, 1.5-6 s;
#   what is through the wall is hidden, and costs by its depth (POST through); the rifle's wall is 0.9-1.3 m off;
#   the fine aim, the sights, the hold on target and the trigger are paid only with a clear line while a shot is asked;
#   hidden costs from 0.5-0.8 s after the shot is no longer asked (time to get back); a shot asked: blocked, the way
#     to go, and what is seen of it other than the head; the stance's height counts once.
# (cover5: clear to shoot 92-96%, but it steps out: the pelvis 37-42 cm to the open side, 66-70% of it but the head seen. The
# place told out was 15 cm past the edge. From the armed expert's first round a peek is a lean from behind the edge: the
# place out is 10 cm short of the edge (a rifle at a corner open left, 2 cm past), the full lean told with it and a quarter
# of the crouch, to set the feet wide under it)
POST = dict(through=20.0, out=-0.10, grace=(30, 18), squat=0.32)
STAGES.append(dict(STAGES[22], name='run', run=True, jog=3.0, armed=0.0))
STAGES.append(dict(STAGES[26], name='post', post=True))  # (28; what it is: above, at POST)
# 29: walking and running, made again (run1, stage 27, measured: no moment at any speed with both feet off the ground; 2.2
# steps a second at every speed told, the step 0.37 m at 0.8 m/s to 0.86 at 2.5; 1.9 m/s its most; the chest 35 degrees
# forward at 0.8 m/s and 48 at 3.0, the head held level over it. A fast walk, stooped: a gait with a foot always down tops
# out near 2.1 m/s on these legs. A third planner's reading, checked so far as measured: nothing asked for a moment in
# the air (the clock's stance half paid a still foot whether or not it touched); told 3.0 and going 1.9 kept most of what
# there was to earn; the trunk's free rooms add to 34 degrees; and the legs were walking's (the ankle 1.4 N m a kg). Here
# ('gait'), from the walking expert unarmed2:
#   the legs stronger for every stage (LEG_*, the limits the game's body gives times the strength drawn: hip 200, knee 220,
#     ankle 200 N m at the mean; 0: as the body has them);
#   the clock by the speed told: a walk under 1.7 m/s (0.62 + 0.27 v strides a second, a foot down 0.66 - 0.04 v of the
#     stride), a run over 2.1 (1.25 + 0.07 v; 0.42 - 0.03 (v - 2.2)), blended between; and it is paid on the feet's contact:
#     a stance foot down and still, a swing foot up;
#   running (over 1.9 m/s told): both feet down costs GAIT; walking: neither down costs GAIT;
#   the chest's tilt past 9 degrees and 2.3 more a m/s told costs TRUNK a radian;
#   the height: a runner may be above what is told (a floor only);
#   told over JOG0, what is paid for nothing (the height, upright, alive, the clock) is paid by the share of the speed made.
GAIT, TRUNK = 1.0, 4.0
# (run3's run was a lean caught by quick steps: told 3.0 m/s, 4.6 steps a second of 0.65 m against the clock's 2.9, in the air
# 19% of the time. Only both feet down cost a runner. Now: a foot down sooner than 0.85 of the clock's stride since it last came
# down costs STEP_FAST by the shortfall (once, at the touch); the share of the last second in the air pays FLY up to the
# clock's own (a foot down 0.38 of the stride at 2.2 m/s told and 0.04 less a m/s: 24% in the air at 2.2, 30% at 3.0;
# before, 0.42 and 0.03 less: 16% and 21%))
# (run4, FLY 1: the steps the clock's (3.35 a second of 0.88 m at 3.0), in the air 10% at 2.5 and 16% at 3.0, no more than run3.
# FLY 3 from run5)
STEP_FAST, FLY = 40.0, 3.0
STAGES.append(dict(STAGES[27], name='gait', gait=True))
# Three experts and getting up (an audit of the six, the splits having been made round scoring since found wrong):
#   the unarmed's gait (29); the armed (30): moving, shooting and cover as one, cover for 4 runs in 10 and the rest as
#   stage 22's armed, from cover5; reaching (31): the grab stage with the armed among them, a hand let off the gun for it.
# What one stage had found and the others lacked is every stage's now: the height counted once while asked, the palm's
# distance at three widths, the trunk's term, the gun's fine terms only with a clear line.
STAGES.append(dict(STAGES[22], name='armed', cover=True, post=True, armed=1.0, covshare=0.4))
STAGES.append(dict(STAGES[24], name='reach', armed=0.5, armgrab=True))
# 32: the student's (walkdistill.py): every expert's situation in one stage. Half armed; the unarmed told to walk and run
# on the gait's clock (gaitun: the armed keep the walk's clock, the one their expert learned on), runs 6 commands in 10;
# cover for 3 runs in 10 of the armed; reaches asked of both as in stage 31, 5-12 s apart.
STAGES.append(dict(STAGES[31], name='student', gait=True, gaitun=True, cover=True, post=True, covshare=0.3, jog=3.0, run=True, runshare=0.6, often=False, regrab=True, freearm=True))  # (regrab, freearm: as the reach expert's stage 33, or its left arm's actions are read wrongly)
# The reach expert from the armed one (33): reach7 and reach8, from a model that had never held a gun, took the hand off
# it and left it 15-19 cm away, 42 cm from a chest pouch, through 4 hours at -5.5 a decision. Stage 31 with cover's five
# inputs kept (no cover given: covshare 0), so the armed expert's 308 inputs fit.
# (reach9, from armed2: armed chest and belt 0% again, the palm 17-37 cm short, nothing in its way. The hand never came back to
# the gun (0-4%): off the gun it was paid 11.1 a decision against 12.1 on it, and a walker whose hand is off is asked nothing
# more, so each armed walker had one request an episode. regrab: asked again with the hand still off; the gun's terms at 0.4
# and the gap's near width a cost until the hand is back)
STAGES.append(dict(STAGES[31], name='reacharmed', cover=True, post=True, covshare=0.0, regrab=True, freearm=True, pouch=True))
# (holster, a key given with --st from reach14: a pistol's holder asked to holster it, 35 in 100 of its body requests. The gun hand's
# palm (the grip in it) to a point by the right hip, in the pelvis's frame: 22-27 cm right of its middle, from the belt to 20 cm
# down the thigh, 4 cm ahead to 6 behind; there when it is within the armed's radius with the bore within HOL_ANG of the pelvis's
# down, PICK_T decisions. The left hand is let go as for any reach and is to hang; when the request ends it comes back to the
# gun and the gun's terms bring the pistol up again: the draw. A request for the right hand of a pistol's holder is one, from
# any tool: ask_reach)
HOL_ANG = 0.6
# Hurt (stages 34-36: the gait, armed and reach experts with it). Only the get-up model had met a weak part or been told of one;
# the experts had the whole body's gain +-20% and torque +-15% and were told nothing (in a clip a leg at 35% slowed the turn and
# the draw a second; getup14 with a leg at 30% stood 99% told of it, 88% told 2 s late, 43% never told). hurt: that share of
# walkers are hit once an episode, a bullet as the game deals it: one part (the trunk, a leg, an arm) to 30-80% of its strength
# (the trunk 50-90%), three in ten from the start, the others any time in the first 14 s, and whole till then. Five inputs after
# cover's (zeros in cover's place where a stage has none, so every expert's inputs line up): each part's strength as getting up is
# told it ((1 - strength) x 2, 0 whole), the trunk, the left and right leg, the left and right arm; told 0-0.5 s after the hit.
# A leg under 60%: told no faster than HURT_V ahead (the game is to ask no run of it).
HURT_V = 1.2
STAGES.append(dict(STAGES[29], name='gaithurt', hurt=0.3))
STAGES.append(dict(STAGES[30], name='armedhurt', hurt=0.3))
STAGES.append(dict(STAGES[33], name='reachhurt', hurt=0.3))
STAGES.append(dict(STAGES[34], name='gaitguns', guns=True))
STAGES.append(dict(STAGES[35], name='armedguns', guns=True))
STAGES.append(dict(STAGES[36], name='reachguns', guns=True))
# 40: a reach with the hand's turn told (reach20 on). A reload's magazine came to the gun 31 degrees off the way it hooks on, and nothing could
# ask otherwise: a request was a place for the palm. Here a share of the armed's requests (turn, a key) go on once the palm is on the
# point: the hand is told a turn there, the one it has come with turned 15-45 degrees more about any axis (so it is one the arm can
# make), and the request is done when the palm is still on the point and the hand within TURN_TOL of that turn, PICK_T decisions. The
# turn's error costs while asked (2 a radian, 1 more outside the tolerance), which comes in from TURN_TOL0 by 0.05 each time half of the
# last 2,000 are made. Told: the turn still to make, as a rotation vector in the hand's own frame, and that one is asked (4 numbers,
# the last of the inputs). Tools ask any turn with ask_turn (in the frame of the body the point is on).
STAGES.append(dict(STAGES[39], name='reachturn', hrot=True, turn=0.5))
TURN_TOL0, TURN_TOL = 0.6, 0.26
# 41: the student's, with the general gun and the hurt (walkdistill.py; stage 32 made again on stage 39): every expert's situation in
# one stage. 6 in 10 armed. All walk and run to 3 m/s, runs 6 commands in 10: the unarmed on the gait's clock, the armed on the walk's
# (gaitun) but told over 1.8 m/s on the gait's, the gun carried lowered (gaitfast: the gait expert's, as run9 had its armed); cover for
# 3 runs in 10 of the armed, 2 covers in 10 peeked from a crouch; reaches as reach19 had them (the pouches, the well, the off hand
# anywhere, the holster), 5-12 s apart, 4 walkers in 10 asked none; the unarmed asked to reach as stage 31's (reach8's). No turn of the hand.
STAGES.append(dict(STAGES[39], name='studentguns', gait=True, gaitun=True, gaitfast=True, covshare=0.3, cornerlow=0.2, jog=3.0, run=True, runshare=0.6, often=False, armed=0.6,
                   holster=1, well=0.25, wide=0.4, rmin=0.04, lookpath=1, looksharp=1.0, lookdown=0.1))
# 42: the student's scenarios (walktune.py): stage 41 with half the walkers on the flat tiles (flat) and 8 in 10 of those run as a game
# runs an enemy (scen; _scenario): what they are told comes from a small machine of phases, each walker's own, in place of the timers:
#   patrol (a walk to a point), run (2-3 m/s to a point, the gun carried; 6 in 10 of the armed's end behind a cover put there, seen
#   only from the arrival), hide and peek (behind it: no shot asked, a shot asked), open (a threat within 60 degrees, standing or
#   moving any way, shots asked on and off), reach (a reload's points one after another, or one request as _picks draws them; at a
#   cover too), stand. The next phase is drawn from a table (_sc_table) by the phase, armed or not, at a cover or not.
# So the changes from one expert's situation to another's come up as a game makes them: a run to a stop to an aim, a reload behind
# a corner and out again, a reach and then a sprint. The others (the terrain's, 2 in 10 of the flat's) are stage 41's walkers.
# sit: the clock's term by whose clock the walker has (the armed's walk form in a stage with the gait's).
STAGES.append(dict(STAGES[41], name='scenarios', scen=0.8, flat=0.5, sit=True))
# 43: the scenarios with two experts' work at once (blend: that share of the reaches begun from a patrol, a run or a move in the open
# are made on the move): the walker keeps going as it was told (the stand a reach orders taken back, and the cost of moving from where
# it was asked) while the hand goes to a point on its own body or its gun: the armed's reload (well, pouch, well), an unarmed hand to a
# point round the body. Nothing in the world is asked on the move. The legs are the mover's work and the arm the reacher's: walktune
# copies each from its own expert. (At a cover a reach was already both: the cover's place and crouch held, stage 42.)
STAGES.append(dict(STAGES[42], name='blends', blend=0.5))
# 44: stage 43 with its faults and stage 42's mended (sc2; neither was changed: student2 is stage 42's). A reach on the move begins
# on the way (a time drawn as a patrol or a run begins; at the goal it was a brake, a turn and a start), not on a run to a cover; a
# mover in the open that leaves its box is walked back to its middle; its crouch is kept through the reach; a walker told to stand
# ready has an aim ahead of it, drawn then; an unarmed hand on a point of its own body is not handed a pistol. The other half of the
# walkers are stage 41's on the terrain, as stage 42 has them (walktune: the armed's legs copied less on the rough tiles' upper levels).
STAGES.append(dict(STAGES[43], name='blends2', sc2=True))
# stage 45: stage 44, a run's goal drawn where the walker already faces (and put there again once it is within 0.3 rad of facing it), so that
# it runs at once: stage 44 held it at 1.0 m/s until within 0.08 rad, its run phase was told over 1.8 m/s a quarter of the time (student3: 5%
# with a rifle, as it no longer turned at small turns told), and student3 lost its running.
STAGES.append(dict(STAGES[44], name='blends3', runahead=True))
# 46: stage 45 with whole storeys of stairs (long: that share of the terrain's walkers on terrain.py's up and down tiles, told 0.5-1.1 m/s straight
# ahead most of the time) and pain in a hurt limb (pain), 4 in 10 hurt. No reaches on the move (blend 0): what walktune has them copy is wrong yet
# (walkblend). Pain, so a hurt leg is spared and not given up (walktests/hurt.json measures both):
#   a leg: costs PAIN['leg'] x how hurt x what it carries past half the body's weight (0 at half, 1 at all of it on that foot): standing on
#   both costs nothing, and a limp, the hurt leg's turn kept short, costs less than an even walk.
#   not used: under PAIN['least'] of the weight on it over the last second or so, up to PAIN['idle'], twice the most the pain can be: hopping,
#   or standing on the good leg alone, never pays.
#   an arm: PAIN['arm'] x how hurt x its torques past PAIN['arm_free'] of what it has left. The gun's terms are many times that: it is still held.
# How hurt: 0 whole, 1 at 30% of its strength. Nothing new is told: the inputs have each part's strength, so student2 goes on from where it is.
PAIN = dict(leg=0.6, idle=1.2, least=0.2, arm=0.3, arm_free=0.35)
STAGES.append(dict(STAGES[45], name='stairspain', blend=0.0, long=0.5, pain=1.0, hurt=0.4))
# 47-50: turns and posture (the user's: student2 takes 1.9 s for 90 degrees to the left with a rifle, 4.2 to the right, and walks stooped, the chest 17
# degrees forward over a pelvis 6-10 back; both are armed8b's, so the experts first: 47 the armed's, 48 the gait's; then a student, 49, its tuning, 50).
# brisk: turns told to 3 rad/s, on the spot three commands in ten. The turn was paid 0.5 x exp(-error^2 / 0.5) of some 13 a decision, so told 1 rad/s and
#   not turning cost 0.4, and told 3 there was no slope to climb. Now TURN_W x the share of the turn told that is made (over about 0.25 s; the wrong
#   way costs), to all of it. The clock quickens with a turn over 0.5 rad/s (TURN_CLOCK strides a second a rad/s): at 2.5 a step is 50 degrees, not 70.
#   An aim that stays put in the world is passed in half a second at such a turn: six in ten of the armed that turn have it up to LED rad ahead
#   of them into the turn, as the game leads one (js/walker.ts), no shot asked.
# upright: the armed's chest had 14 degrees more free tilt (meant for an aim up or down) and 40 degrees of bend: now only as the aim is up or
#   down. The bend from the pelvis to the chest past 8 degrees (more crouched, aiming up or down) costs BEND a radian, the pelvis tipped back past 3
#   TIP. And a lowered gun's butt may come down off the shoulder as far as DROP: held there with the bore 45 degrees down, it drew the chest after it.
TURN_W, TURN_CLOCK, LED, BEND, TIP = 8.0, 0.2, 0.65, 3.0, 1.5
DROP = dict(rifle=0.12, pistol=0.2)  # (m)
BRISK = dict(brisk=True, upright=True, turn=3.0)
STAGES.append(dict(STAGES[38], name='armedturn', spin=0.3, flat=0.5, cornerlow=0.2, **BRISK))
STAGES.append(dict(STAGES[37], name='gaitturn', spin=0.25, flat=0.4, runshare=0.5, armed=0.3, carry=1, lookpath=1, looksharp=1.0, lookdown=0.1, **BRISK))
STAGES.append(dict(STAGES[41], name='studentturn', spin=0.25, flat=0.3, **BRISK))
STAGES.append(dict(STAGES[46], name='stairspainturn', spin=0.25, **BRISK))
# 51-52: someone to shoot who is not in front (the user's goal for the turns: to answer quickly what is not ahead). walktests/react.json: student2, standing, a rifle
# lowered, takes 2.2 s to the first hit at 90 degrees, 4.3 at 175 (5.6 to the right), and one in seven never hits in 7 s; armed9 (stage 47) no sooner. No stage had it:
# aims were drawn within 70 degrees of the front and the turn told apart from the aim. react: that share of the time an armed walker on the flat, not at a cover,
# has someone 17-180 degrees round, either side, for 3-7 s, and is told as the game tells it (js/walker.ts follow(), REACT its numbers, as walktest's GAME): the turn
# 2.5 x what is left (to 2.5 rad/s; 1.5 going over 1 m/s), the gun up, the aim held 0.65 rad toward it until it is within that, the shot asked from then; half stop to
# turn, the rest keep their way (over 0.55 m/s the body turned half way at most, as the game's). TURN_W 8 (at 2 and at 4 a turn with the gun up earned no more than its hold lost: 1.3-1.5 a decision).
# 51 the armed's (from 47), 52 the student's (from 49).
REACT = dict(gain=2.5, rate=2.5, rate_going=1.5, near=0.35, reach=(0.65, 1.1), slow=(0.55, 0.25), part=(0.5, 1.0), sharp=((1.2, 0.3), (0.6, 0.6)), back=0.8, sidle=0.6)
STAGES.append(dict(STAGES[47], name='armedreact', react=0.35))
STAGES.append(dict(STAGES[49], name='studentreact', react=0.2))
# (reach11-12, looked over by a second reader. pouch: the armed asked for the pouches themselves (a chest pouch and a belt pouch a
# quarter each of their body requests, the magazine well a fifth: of the points round the body 2 in 100 were on a chest pouch and
# under 1 on a belt pouch); 4-6 s for it, as a door's handle has (2-4 s was a walking unarmed hand's); a radius of their own
# from 15 cm (reach_ra: reach_r came down on the unarmed's results alone, and the armed met 6 cm from the first). And with
# freearm the left shoulder is seen as it is told: unrolled while the hand is off the gun)
# (reach10, regrab: the hand back on the gun 78-98%, the pouches still 0%, the palm 21-30 cm short. freearm: an armed arm's
# action is a turn from the hold, an unarmed arm's from hanging; with the hand off the gun the left arm's is the unarmed's)
# (stage 17 on, 'armstops': the upper arm also stops 45 degrees across the body's middle, and turned 80 degrees either way
# about its own length: an early get-up model stood with its forearms pointing back, and only a cost kept later ones from it)
ARM_IN, ARM_TW, TW_K, TW_C = 45.0, 80.0, 300.0, 2.0
# The stops, degrees: a ball joint turns as far any way (the back 45 and 50 degrees, the shoulder 175), a person's does
# not: the lower back bends 25 back and the chest 20 (the two balls allowed 95), and the upper arm goes 50 behind the
# body. [x: forward (-), back (+)], [y: twist], [z: to a side]; a spring past each (N m/rad) and its damping.
STOPS = dict(spine=([-45, 25], [-10, 10], [-25, 25], 3000.0, 60.0), chest=([-40, 20], [-35, 35], [-25, 25], 3000.0, 60.0), neck=([-50, 60], [-999, 999], [-45, 45], 300.0, 4.0))  # (the neck's twist: the ball's own range; a stop's torque is at most 0.15 of its spring, 9 degrees past)
ARM_BACK, ARM_K, ARM_C = 50.0, 1500.0, 25.0  # (the upper arm: degrees behind the chest's plane; the spring, its damping)


def node(js):
    return subprocess.run(['node', '--no-warnings', '-e', js], cwd=ROOT, capture_output=True, text=True, check=True).stdout


def segdist(p1, q1, p2, q2):
    """The closest distance between segments p1-q1 and p2-q2 ([.., 3] each)."""
    d1, d2, r = q1 - p1, q2 - p2, p1 - p2
    a, e, f = (d1 * d1).sum(-1), (d2 * d2).sum(-1), (d2 * r).sum(-1)
    c, b = (d1 * r).sum(-1), (d1 * d2).sum(-1)
    s = ((b * f - c * e) / (a * e - b * b).clamp_min(1e-9)).clamp(0, 1)
    t = ((b * s + f) / e).clamp(0, 1)
    s = ((b * t - c) / a).clamp(0, 1)
    return ((p1 + d1 * s[..., None]) - (p2 + d2 * t[..., None])).norm(dim=-1)


def rot6(q):
    """The first two columns of a quaternion's (w x y z) rotation matrix, column by column: [.., 6]."""
    w, x, y, z = q.unbind(-1)
    c0 = torch.stack([1 - 2 * (y * y + z * z), 2 * (x * y + w * z), 2 * (x * z - w * y)], -1)
    c1 = torch.stack([2 * (x * y - w * z), 1 - 2 * (x * x + z * z), 2 * (y * z + w * x)], -1)
    return torch.cat([c0, c1], -1)


class WalkGpuEnv:
    def __init__(self, n=4096, device='cuda', seed=1, graphs=True, stage=0, terrain=None, leg_contacts=True, stock=False, walls=None, mags=False, long=None):
        self.n, self.dev, self.graphs = n, torch.device(device), graphs
        self.terrain = STAGES[stage].get('terrain', False) if terrain is None else terrain
        self.T = Terrain(device, long=bool(STAGES[stage].get('long')) if long is None else long); self.kinds = self.T.kinds
        dv = self.dev
        self.gen = torch.Generator(device=dv); self.gen.manual_seed(seed)
        # (one body: the hinged hips, mujoco/walker_hip.xml. The ball-hip body of walk1 to walk24 is in git, up to bade0990. compat is how the
        # hips are seen and driven, as those walkers were: every walker since goes on from them; a get-up model has the hinges as they are)
        self.compat = bool(STAGES[stage].get('hipcompat')) or not STAGES[stage].get('hip')
        # ---- the body, as the game makes it
        J = json.loads(node("const { MjBody: M } = require('./dist/js/mjbody.js'); process.stdout.write(JSON.stringify(M.joints(M.WALKER_HIP)))"))  # (the hip three hinges, a person's ranges, not a ball)
        # (compat: the hip body driven and seen as the ball-hip walker was: each hip's three hinges shown as the ball's
        # rotation and turn rate, its three action numbers read as the ball's and turned into the hinges' targets. A
        # ball-hip checkpoint (walk24) then moves this body from its first step, and trains on from there)
        Jl = json.loads(node("const { MjBody: M } = require('./dist/js/mjbody.js'); process.stdout.write(JSON.stringify(M.joints(M.WALKER)))")) if self.compat else J
        qa, da = 7, 6
        for j in J:
            j['qa'], j['da'] = qa, da; qa += j['nq']; da += j['nv']
        for j in J:  # (the stronger legs)
            f_ = {'thigh': LEG_HIP, 'shin': LEG_KNEE, 'foot': LEG_ANKLE}.get(j['name'][:-3], 0.0) if j['name'].endswith('_x') else 0.0
            if f_ > 0: j['f'] = f_
        self.J = J
        xml = open(os.path.join(GYM, 'mujoco', 'walker_hip.xml')).read()
        if walls:  # (for tools: solid boxes in the world, (cx, cy, cz, hx, hy, hz) each, that the body touches as it does the floor. The gun has no
            # contacts and passes through them; the height scan does not see them; no walker has trained against one)
            xml = xml.replace('<worldbody>', '<worldbody>' + ''.join(f'<geom type="box" pos="{w[0]:.4f} {w[1]:.4f} {w[2]:.4f}" size="{w[3]:.4f} {w[4]:.4f} {w[5]:.4f}" contype="1" conaffinity="2"/>' for w in walls), 1)
        if STAGES[stage].get('armtouch'):  # (the forearms and hands against the trunk, the head, the legs and each other; the upper arms against the legs)
            for nms, g in ((('gpelvis',), 'fromto="-0.1 0 0 0.1 0 0" size="0.1" mass="11"'), (('gspine',), 'fromto="0 0 0 0 0.17 0" size="0.12" mass="6"'), (('gchest',), 'fromto="0 0.06 0 0 0.24 0" size="0.15" mass="14"'), (('ghead',), 'pos="0 0.19 0" size="0.11" mass="5"'),
                           (('guarmL', 'guarmR'), 'fromto="0 0 0 0 -0.29 0" size="0.05" mass="2.2"'), (('gfarmL', 'gfarmR'), 'fromto="0 0 0 0 -0.27 0" size="0.042" mass="1.3"'), (('ghandL', 'ghandR'), 'pos="0 -0.05 0" size="0.034 0.05 0.018" mass="0.5"')):
                parts = xml.split(' ' + g); assert len(parts) == len(nms) + 1, nms  # (the left side's comes first in the file)
                xml = parts[0] + ''.join(f' name="{nm}" {g}' + parts[c + 1] for c, nm in enumerate(nms))
            prs = [(a + sd, b) for sd in 'LR' for a in ('gfarm', 'ghand') for b in ('gpelvis', 'gspine', 'gchest', 'ghead', 'gthighL', 'gthighR', 'gshinL', 'gshinR')]
            prs += [('guarm' + sd, b) for sd in 'LR' for b in ('gthighL', 'gthighR')] + [(a + 'L', b + 'R') for a in ('gfarm', 'ghand') for b in ('gfarm', 'ghand')]
            ptxt = ''.join(f'<pair geom1="{a}" geom2="{b}"/>' for a, b in prs)
            xml = xml.replace('</contact>', ptxt + '</contact>') if '</contact>' in xml else xml.replace('</mujoco>', '<contact>' + ptxt + '</contact></mujoco>')
        if not leg_contacts: xml = re.sub(r'<contact>.*?</contact>', '', xml, flags=re.S)  # (the legs passing through each other, as before stage 7)
        if stock:  # (a trial: the rifle's butt as a ball that bears on the chest, placed to just touch it in the game's hold (the stickman's chest is 3 cm fatter than the hold's stock point))
            a = '<geom type="capsule" fromto="0 0.06 0 0 0.24 0" size="0.15" mass="14"/>'; b = '<site name="support" pos="-0.01 -0.028 -0.39"/>'
            assert a in xml and b in xml
            xml = xml.replace(a, a.replace('<geom ', '<geom name="gchest" ')).replace(b, '<geom name="gstock" type="sphere" pos="0 0 0.02" size="0.025" mass="0" contype="0" conaffinity="0"/>' + b)
            xml = xml.replace('</contact>', '<pair geom1="gstock" geom2="gchest"/></contact>') if '</contact>' in xml else xml.replace('</mujoco>', '<contact><pair geom1="gstock" geom2="gchest"/></contact></mujoco>')
        self.mags = bool(mags)
        if mags:  # (for tools, no walker trained with them: two magazines as bodies of their own, each a box that touches the floor alone; held
            # by equalities switched on and off (mag_weld, mag_pin): welded in the left hand as it is gripped, pinned to the palm, pinned at two
            # points on the gun's front lip (a hinge across it), welded in the gun (latched), welded on the chest (in its pouch). A magazine's
            # frame is the gun's when it is seated)
            xml = xml.replace('</worldbody>', ''.join(f'<body name="mag{k}" pos="{0.4 + 0.2 * k} 0.4 -0.7"><freejoint name="mag{k}_j"/><geom name="gmag{k}" type="box" pos="{MAGC[0]} {MAGC[1]} {MAGC[2]}" size="0.012 0.095 0.03" mass="0.45" priority="1" solref="0.025 1"/></body>' for k in (0, 1)) + '</worldbody>', 1)
            eqs = ''.join(f'<weld name="mag{k}_grip" body1="handL" body2="mag{k}" active="false" solref="0.02 1"/><connect name="mag{k}_ball" body1="handL" body2="mag{k}" anchor="0 -0.06 0" active="false" solref="0.02 1"/>'
                          f'<connect name="mag{k}_lipa" body1="gun" body2="mag{k}" anchor="0 0 0" active="false" solref="0.01 1"/><connect name="mag{k}_lipb" body1="gun" body2="mag{k}" anchor="0 0 0" active="false" solref="0.01 1"/>'
                          f'<weld name="mag{k}_latch" body1="gun" body2="mag{k}" active="false" solref="0.01 1"/><weld name="mag{k}_pouch" body1="chest" body2="mag{k}" active="false" solref="0.01 1"/>' for k in (0, 1))
            assert '</equality>' in xml; xml = xml.replace('</equality>', eqs + '</equality>', 1)
        if self.terrain: xml = self.T.xml(xml)  # (every tile's boxes in the one world)
        mjm = mujoco.MjModel.from_xml_string(xml)
        for j in J:
            if not j.get('passive'): mjm.dof_damping[j['da']:j['da'] + j['nv']] = j['kv']
        # (the guns as next to nothing in the model as compiled: its constants (each body's and joint's inverse weight,
        # which set how soft contacts and limits are) left and right alike; each world sets its own gun's mass)
        for nm in ('gun', 'pistol'):
            gb = mjm.body(nm).id; k0 = 1e-4 / mjm.body_mass[gb]
            mjm.body_mass[gb] *= k0; mjm.body_inertia[gb] *= k0
        self.mjm = mjm
        mjd = mujoco.MjData(mjm)
        mujoco.mj_setConst(mjm, mjd)
        self.mass = float(mjm.body_mass[1:].sum()) - (0.9 if mags else 0.0)
        mujoco.mj_forward(mjm, mjd)
        # (standing height: the pelvis lowered until the lowest point of a foot is on the floor)
        low = min(mjd.geom_xpos[mjm.geom(nm).id][1] - (mjm.geom_size[mjm.geom(nm).id][0] if mjm.geom_type[mjm.geom(nm).id] == mujoco.mjtGeom.mjGEOM_CAPSULE else mjm.geom_size[mjm.geom(nm).id][1])
                  for nm in ('heelL', 'soleL', 'foreL'))
        self.h0 = float(mjd.qpos[1] - low)
        self.qpos0 = torch.tensor(mjd.qpos, device=dv, dtype=torch.float32); self.qpos0[1] = self.h0
        self.m = mjw.put_model(mjm)
        self.d = mjw.put_data(mjm, mjd, nworld=n, nconmax=(96 if STAGES[stage].get('armtouch') else 64 if walls or STAGES[stage].get('getup') else 32) + (16 if mags else 0), njmax=(448 if STAGES[stage].get('armtouch') else 320 if walls or STAGES[stage].get('getup') else 224 if self.terrain else 160) + (64 if mags else 0))  # (on stairs a world can need 133 rows; past njmax they are dropped; the legs' contacts and the two-hand hold add some)
        t = wp.to_torch
        self.qpos, self.qvel, self.xpos, self.xquat, self.gxpos = t(self.d.qpos), t(self.d.qvel), t(self.d.xpos), t(self.d.xquat), t(self.d.geom_xpos)
        self.qfrc, self.xfrc = t(self.d.qfrc_applied), t(self.d.xfrc_applied)
        self.xipos = t(self.d.xipos)
        self.eq = t(self.d.eq_active)  # (the two-hand hold, each world's own)
        self.nvw = 6 + sum(j['nv'] for j in J)  # (the walker's own speeds: a magazine's come after them)
        # (per-world model fields, for the randomization: each world its own masses, inertias and friction)
        def batch(field):
            a = getattr(self.m, field)
            setattr(self.m, field, wp.array(np.repeat(a.numpy(), n, 0), dtype=a.dtype, device=a.device))
            return wp.to_torch(getattr(self.m, field))
        self.bmass, self.binert, self.gfric = batch('body_mass'), batch('body_inertia'), batch('geom_friction')
        self.spos = batch('site_pos'); self.sup_site = mjm.site('support').id; self.psup_site = mjm.site('psupport').id  # (guns: each world's gun its own support point)
        self.bpos = batch('body_pos'); self.gpos0 = {b: (torch.tensor(mjm.body_pos[mjm.body(b).id], device=dv, dtype=torch.float32), torch.tensor(mjm.body_quat[mjm.body(b).id], device=dv, dtype=torch.float32)) for b in ('gun', 'pistol')}  # (and its own place in the firing hand)
        self.g_butt = torch.full((n,), STOCK[0][2], device=dv); self.g_sup = torch.full((n,), -RSUP[2], device=dv); self.g_mag = torch.tensor(RMAG, device=dv).expand(n, 3).clone()
        self.g_supy = torch.full((n,), RSUP[1], device=dv); self.g_psup = torch.tensor(PSUP, device=dv).expand(n, 3).clone(); self.g_grip = torch.zeros(n, 2, device=dv); self.g_sh = torch.zeros(n, device=dv)
        self.bmass0, self.binert0, self.gfric0 = self.bmass[0].clone(), self.binert[0].clone(), self.gfric[0].clone()
        self.fric_g = torch.tensor([g for g in range(mjm.ngeom) if mjm.geom_bodyid[g] == 0] + [mjm.geom(nm).id for nm in ('heelL', 'soleL', 'foreL', 'heelR', 'soleR', 'foreR')], device=dv)
        self.bid = {mjm.body(i).name: i for i in range(mjm.nbody)}
        if mags:
            self.eqd = batch('eq_data'); self.eqi = {mjm.eq(i).name: i for i in range(mjm.neq)}
            self.mag_qa = [int(mjm.jnt_qposadr[mjm.joint(f'mag{k}_j').id]) for k in (0, 1)]; self.mag_da = [int(mjm.jnt_dofadr[mjm.joint(f'mag{k}_j').id]) for k in (0, 1)]
        self.gid = {nm: mjm.geom(nm).id for nm in ('heelL', 'soleL', 'foreL', 'heelR', 'soleR', 'foreR')}
        self.gun = self.bid['gun']; self.gun_kg0 = float(mjm.body_mass[self.gun])
        self.pist = self.bid['pistol']; self.pist_kg0 = float(mjm.body_mass[self.pist])
        # ---- the actuated joints: hinges and balls, in J order (the action's order: mirror.py JointMap.act)
        act = [i for i, j in enumerate(J) if not j.get('passive')]
        self.H = [i for i in act if J[i]['type'] == 'hinge']; self.B = [i for i in act if J[i]['type'] == 'ball']
        self.jn_h, self.jn_b = [J[i]['name'] for i in self.H], [J[i]['name'] for i in self.B]
        mk = lambda names, pre: torch.tensor([float(any(nm.startswith(x) for x in pre)) for nm in names], device=dv)[None]
        self.m_part = {g: [mk(nms, pre) for nms in (self.jn_h, self.jn_b)] for g, pre in (('trunk', ('spine', 'chest', 'neck')), ('legL', ('thighL', 'shinL', 'footL')), ('legR', ('thighR', 'shinR', 'footR')), ('armL', ('uarmL', 'farmL', 'handL')), ('armR', ('uarmR', 'farmR', 'handR')))}  # (each part's joints)
        L = lambda xs: torch.tensor(xs, device=dv)
        self.H_qa, self.H_da = L([J[i]['qa'] for i in self.H]), L([J[i]['da'] for i in self.H])
        self.B_qa = L([[J[i]['qa'] + k for k in range(4)] for i in self.B]); self.B_da = L([[J[i]['da'] + k for k in range(3)] for i in self.B])
        D2R = math.pi / 180
        self.h_lo, self.h_hi = L([J[i]['lo'] * D2R for i in self.H]).float(), L([J[i]['hi'] * D2R for i in self.H]).float()
        self.b_rng = L([J[i]['range'] * D2R for i in self.B]).float()
        self.kp_h, self.f_h = L([J[i]['kp'] for i in self.H]).float(), L([J[i]['f'] for i in self.H]).float()
        self.kp_b, self.f_b = L([J[i]['kp'] for i in self.B]).float(), L([J[i]['f'] for i in self.B]).float()
        # where each action number goes: the joints' (ball 3, hinge 1) in J order, then the stiffness groups
        slots, o = {}, 0
        for i in act:
            k = 3 if J[i]['type'] == 'ball' else 1
            slots[i] = list(range(o, o + k)); o += k
        self.NA = o
        self.a_h = L([slots[i][0] for i in self.H]); self.a_b = L([slots[i] for i in self.B])
        self.AJ = self.NA + len(GROUPS)   # (the joints' and stiffness numbers)
        self.ACT = self.AJ + 1            # (and the trigger)
        grp = lambda j: 'trunk' if not j['side'] else ('leg' if j['bone'][:-1] in ('thigh', 'shin', 'foot', 'toe') else 'arm') + j['side']
        self.g_h = L([GROUPS.index(grp(J[i])) for i in self.H]); self.g_b = L([GROUPS.index(grp(J[i])) for i in self.B])
        # hinges' observation and limits: all of them (the toes too)
        self.Ho = [i for i, j in enumerate(J) if j['type'] == 'hinge']
        self.Ho_qa = L([J[i]['qa'] for i in self.Ho])
        self.ho_lo, self.ho_hi = L([J[i]['lo'] * D2R for i in self.Ho]).float(), L([J[i]['hi'] * D2R for i in self.Ho]).float()
        self.Bo = [i for i, j in enumerate(J) if j['type'] == 'ball']
        # ---- the mirror maps (bodygym/mirror.py): the observation, the action, the critic's extras
        jm = JointMap(Jl); self.jm = jm
        maj = Layout().piece(*jm.act()).piece([1, 0, 2, 4, 3], [1] * 5)
        ma = Layout().piece(maj.perm, maj.sign).scalar(1)   # (the trigger)
        jq = jm._block(lambda j: 6 if j['type'] == 'ball' else 1, lambda j: ROT6 if j['type'] == 'ball' else jm._hinge(j), lambda j: True)
        mo = Layout().scalar(1).vec(1).vec(1).axial(1).piece(*jq).piece(*jm.v())
        mo.piece(maj.perm, maj.sign).piece(maj.perm, maj.sign)  # (the last action, the filtered command: the joints' and stiffness numbers)
        mo.scalar(1).neg(2).swap(2).scalar(1)                # (the command: forward, side, turn; the clock; standing still)
        mo.grid(len(SCAN_F), len(SCAN_X)).swap(3)            # (the height scan; the ground under each foot's heel, sole and forefoot)
        mo.scalar(1)                                         # (the stance: crouch depth)
        gu = bool(STAGES[stage].get('getup'))  # (getting up: the pistol and armed flags carry the left and right leg's strength, the shot asked for and its tolerance the arms': pairs that swap)
        mo.vec(1); mo.swap(1) if gu else mo.scalar(2)        # (the aim: the target's direction in the heading frame, 0 unarmed; a pistol; armed)
        self.ARMED = mo.size - 1  # (the armed flag)
        # (shooting: the aim in the gun's frame (x its right, y its up, -z along the bore; 0 unarmed), a shot asked for,
        # how close it must be (rad x 5), the gun's cycle left (of its gap), the last trigger)
        mo.vec(1); mo.swap(1).scalar(2) if gu else mo.scalar(4)
        mo.scalar(1)                                         # (sights: how unsure the aim it is told is, sigma x 10)
        mo.neg(1)                                            # (the lean told: -1 left to 1 right)
        mo.scalar(1)                                         # (the kick to expect: the gun's impulse a shot, N s / 10; 0 unarmed)
        mo.scalar(1)                                         # (ready: shots may come, the gun up on the aim; 0: carried lowered, and unarmed)
        if STAGES[stage].get('pick'): mo.vec(1).neg(1)               # (picking up: the point from the pelvis in the heading frame; the hand, -1 left, 1 right)
        if STAGES[stage].get('cover'): mo.neg(1).scalar(1).neg(1).scalar(2)  # (cover: the open side, low wall, the edge to the side, the wall ahead, its height)
        if STAGES[stage].get('hurt'):  # (each part's strength: the trunk, the legs, the arms; cover's five first, zeros where there is none)
            if not STAGES[stage].get('cover'): mo.scalar(5)
            mo.scalar(1).swap(1).swap(1)
        if STAGES[stage].get('guns'): mo.scalar(7)                   # (the gun's numbers, see GUNS)
        if STAGES[stage].get('hrot'): mo.scalar(4)                   # (the hand's turn asked: what is left of it, a rotation vector in the hand's frame; asked)
        self.OBS = mo.size
        if gu: self.ARMED = mo.size - 1  # (the trainer's armed test: the ready input, 0 for the unarmed)
        # (the shouldered hold's arms, for the rifle carriers' action (stage 8): which hinges and balls, and their values)
        jn = [j['name'] for j in self.J]
        self.sh_h = [self.H.index(jn.index(nm)) for nm in ('farmL_x', 'farmR_x')]
        self.sh_hv = torch.tensor([SHOULDERED['farmL_x'][0], SHOULDERED['farmR_x'][0]], device=self.dev)
        self.sh_b = [self.B.index(jn.index(nm)) for nm in ('uarmL', 'uarmR')]
        self.sh_bq = torch.tensor([SHOULDERED['uarmL'], SHOULDERED['uarmR']], device=self.dev)
        self.ph_hv = torch.tensor([PISTOL_HOLD['farmL_x'][0], PISTOL_HOLD['farmR_x'][0]], device=self.dev)
        self.ph_bq = torch.tensor([PISTOL_HOLD['uarmL'], PISTOL_HOLD['uarmR']], device=self.dev)
        self.mo, self.ma = mo, ma
        self.mp = Layout().scalar(3).swap(1).swap(1).scalar(1).scalar(3).vec(1).scalar(2).scalar(1).scalar(1).vec(1)  # (the last: sights, the true aim in the gun's frame; assist, kp and torque scales; feet down; feet heights; the pull; friction, delay, mass scale; the push (heading frame, in body weights), on the pelvis, on the chest; the gun's mass / 5 kg; its recoil / 5)
        self.PRIV = self.mp.size
        self.ey = torch.tensor([0.0, 1.0, 0.0], device=dv); self.enz = torch.tensor([0.0, 0.0, -1.0], device=dv)
        self.alpha = 1 - math.exp(-DT / FILT)
        self.energy_k = 0.0  # (the energy term's share of its weight: the trainer ramps it)
        self.foot_gs = torch.tensor([self.gid[nm] for nm in ('heelL', 'soleL', 'foreL', 'heelR', 'soleR', 'foreR')], device=dv)
        self.foot_r = torch.tensor([0.035, 0.03, 0.03] * 2, device=dv)  # (each foot geom's centre above its lowest point)
        self.foot_x = torch.tensor([self.H.index(i) for i, j in enumerate(J) if j['name'] in ('footL_x', 'footR_x')], device=dv)
        # the posture's joints (among the balls) and the legs' segments
        bn = [J[i]['name'] for i in self.B]
        # (the signs of the shoulders' part of the observation seen half a turn about the arm's length: the first column of its rotation; its x and z rates)
        rq, o_ = [], 0
        for j in Jl:
            k = 6 if j['type'] == 'ball' else 1
            rq += ([-1.0] * 3 + [1.0] * 3) if j['name'] in ('uarmL', 'uarmR') else [1.0] * k
        if self.compat:  # (each hip's hinges: where their angles and rates are, which of the hinges they are, their action numbers)
            hp = [[next(i for i, j in enumerate(J) if j['name'] == f'thigh{sd}_{ax}') for ax in 'xzy'] for sd in 'LR']
            self.hip_qa = L([[J[i]['qa'] for i in t3] for t3 in hp]); self.hip_da = L([[J[i]['da'] - 6 for i in t3] for t3 in hp])
            self.hip_h = L([[self.H.index(i) for i in t3] for t3 in hp]); self.hip_a = L([[slots[i][0] for i in t3] for t3 in hp]); self.hip_rng = 125 * D2R
            self.hip_first = {t3[0]: k for k, t3 in enumerate(hp)}; self.hip_rest = {i for t3 in hp for i in t3[1:]}
        self.roll_q = torch.tensor(rq, device=dv); self.roll_v = torch.ones(self.nvw - 6, device=dv)
        for nm in ('uarmL', 'uarmR'):
            da = next(j['da'] for j in self.J if j['name'] == nm) - 6; self.roll_v[da] = -1.0; self.roll_v[da + 2] = -1.0
        self.roll_qR = self.roll_q.clone(); self.roll_vR = self.roll_v.clone(); oL = 0  # (the right shoulder alone seen rolled: freearm)
        for j in Jl:
            if j['name'] == 'uarmL': break
            oL += 6 if j['type'] == 'ball' else 1
        self.roll_qR[oL:oL + 3] = 1.0; daL = next(j['da'] for j in self.J if j['name'] == 'uarmL') - 6; self.roll_vR[daL] = 1.0; self.roll_vR[daL + 2] = 1.0
        self.pose_arm = torch.tensor([bn.index('uarmL'), bn.index('uarmR')], device=dv); self.pose_trunk = torch.tensor([bn.index('spine'), bn.index('chest')], device=dv)
        f3 = lambda v: torch.tensor(v, device=dv, dtype=torch.float32)
        self.legseg = [(self.bid[b + 'L'], self.bid[b + 'R'], f3(a), f3(e), r) for b, a, e, r in LEGSEG]
        self._alloc()
        self.set_stage(stage)
        n_, dv_ = self.n, self.dev; zl = lambda: torch.zeros(n_, dtype=torch.long, device=dv_)
        self.sc_on = torch.zeros(n_, dtype=torch.bool, device=dv_); self.sc_auto = torch.zeros(n_, dtype=torch.bool, device=dv_); self.sc_ph, self.sc_prev, self.sc_t, self.sc_since, self.sc_ck, self.sc_seq, self.sc_nseq, self.sc_tw = (zl() for _ in range(8))
        self.sc_goal = torch.zeros(n_, 3, device=dv_); self.sc_v = torch.zeros(n_, device=dv_); self.sc_mr = torch.zeros(n_, dtype=torch.bool, device=dv_); self.sc_cmd = torch.zeros(n_, 3, device=dv_)
        self.sc_mrt = torch.full((n_,), 10 ** 6, dtype=torch.long, device=dv_); self.sc_dep = torch.zeros(n_, device=dv_); self.sc_al = torch.zeros(n_, dtype=torch.bool, device=dv_)
        if self.terrain and self.st.get('long'):  # (that share of those on the terrain on a storey's flight, up or down)
            self.kind = torch.where((self.kind > 0) & (self._rand(n_) < self.st['long']), len(KINDS) + (self._rand(n_) < 0.5).long(), self.kind)
        if self.terrain and self.st.get('flat'): self.kind = torch.where(self._rand(n_) < self.st['flat'], torch.zeros_like(self.kind), self.kind)
        self.graph = None

    # ------------------------------------------------------------------ state
    def _alloc(self):
        n, dv = self.n, self.dev
        z = lambda *s: torch.zeros(n, *s, device=dv)
        self.filt, self.last, self.prev_act = z(self.ACT), z(self.ACT), z(self.ACT)
        self.cmd = z(3); self.still = z(); self.depth = z(); self.lean = z(); self.phase = z(); self.freq = z()
        self.t = torch.zeros(n, dtype=torch.long, device=dv); self.tcmd = torch.zeros(n, dtype=torch.long, device=dv)
        self.kps, self.fs = torch.ones(n, device=dv), torch.ones(n, device=dv)
        self.cq_prev = torch.zeros(n, 4, device=dv); self.limp = torch.ones(n, device=dv); self.settle = torch.zeros(n, dtype=torch.long, device=dv); self.upt = torch.full((n,), -1.0, device=dv); self.tired = torch.zeros(n, device=dv)  # (getting up: the body limp while it comes to rest; when it first stood)
        self.bel_h, self.bel_b = torch.ones(n, len(self.H), device=dv), torch.ones(n, len(self.B), device=dv)  # (hurt: each joint's strength as the walker is told it)
        self.hurt_h, self.hurt_b = torch.ones(n, len(self.H), device=dv), torch.ones(n, len(self.B), device=dv); self.hurt_at = torch.full((n,), 10 ** 9, dtype=torch.long, device=dv); self.hurt_tell = self.hurt_at.clone(); self.hurt_leg = torch.ones(n, device=dv)
        self.weak_h, self.weak_b = torch.ones(n, len(self.H), device=dv), torch.ones(n, len(self.B), device=dv)  # (for tools: each joint's strength, 1 whole: its gain and its most torque both; see weaken)
        self.feet_prev = z(2, 3); self.fresh = torch.ones(n, dtype=torch.bool, device=dv); self.fresh_1 = self.fresh.clone(); self.fresh2 = self.fresh.clone()
        self.lat = torch.zeros(n, dtype=torch.bool, device=dv); self.lag = z(self.ACT)  # (the action delay: one decision late, or none)
        self.fric = torch.ones(n, device=dv); self.mscale = torch.ones(n, device=dv)
        nb = self.mjm.nbody
        self.head_p, self.head_v, self.head_q, self.xi_prev = z(3), z(3), z(4), z(nb, 3)
        self.MS = ('ret', 'verr', 'werr', 'cot_w', 'cot_d', 'len', 'effort', 'ankle', 'heel', 'stance', 'head', 'angmom', 'dcmd', 'support', 'herr', 'depth', 'aim', 'legs', 'pose', 'stock', 'shots', 'hits', 'unasked', 'wanted', 'sight', 'lean', 'leant')
        self.kick = KICK  # (a real gun's, as the game has it; walkppo begins its own ramp)
        # the terrain: each walker's tile kind (fixed; a fifth on the flat), its difficulty (moves with success), where it started
        L_ = torch.long
        if self.terrain:
            self.kind = torch.where(self._rand(n) < 0.2, 0, 1 + (self._rand(n) * (len(KINDS) - 1)).long().clamp(max=len(KINDS) - 2)).to(L_)
            self.level = (self._rand(n) * 4).long()
        else:
            self.kind = torch.zeros(n, dtype=L_, device=dv); self.level = torch.zeros(n, dtype=L_, device=dv)
        self.hold = False  # (True: the levels stay put, for tools)
        self.re_on = torch.zeros(n, dtype=torch.bool, device=dv); self.re_tg, self.re_y0, self.re_sp, self.re_pitch = z(), z(), z(), z(); self.re_t = torch.zeros(n, dtype=torch.long, device=dv); self.re_shoot = torch.zeros(n, dtype=torch.bool, device=dv)
        self.yaw_ema = z(); self.led = z(); self.led_on = torch.zeros(n, dtype=torch.bool, device=dv)  # (brisk: the turn made over the last quarter second; the aim's lead into a turn)
        self.load_ema = torch.full((n, 2), 0.5, device=dv)  # (each foot's share of the weight, over about a second: _pain)
        self.zstart = z()
        # pushes: the force (world), on which body (0 the pelvis, 1 the chest), decisions it has left, decisions to the next
        self.push_f = z(3); self.push_b = torch.zeros(n, dtype=L_, device=dv)
        self.push_left = torch.zeros(n, dtype=L_, device=dv); self.push_next = torch.full((n,), 10 ** 9, dtype=L_, device=dv)
        # each walker's push strength, 0 to 1 of the stage's (up 0.1 an episode it stands through, down 0.1 a fall), and
        # decisions since its last push ended (a fall soon after a push doesn't count against its terrain level)
        self.plevel = z(); self.since_push = torch.full((n,), 10 ** 6, dtype=L_, device=dv)
        self.push_big = torch.zeros(n, dtype=torch.bool, device=dv)
        self.had_push = torch.zeros(n, dtype=torch.bool, device=dv)  # (pushed this episode: falling short then isn't the terrain's doing)
        # armed: the rifle in both hands, its mass; the aim (a direction in the world, unit) and decisions to the next
        self.armed = torch.zeros(n, dtype=torch.bool, device=dv); self.gunkg = z()
        self.pistol = torch.zeros(n, dtype=torch.bool, device=dv)  # (of the armed: a pistol in the right hand alone, not the rifle in both)
        self.blur = z(2); self.sigma = z()
        self.pick = torch.zeros(n, dtype=torch.bool, device=dv); self.pick_p = z(3); self.pick_hand = z(); self.tpick = torch.full((n,), 120, dtype=L_, device=dv); self.pick_near = torch.zeros(n, dtype=L_, device=dv)
        self.cov_kind = torch.zeros(n, dtype=L_, device=dv); self.cov_side = z(); self.cov_edge = z(); self.cov_d = z(); self.cov_top = z(); self.cov_o = z(3); self.cov_f = z(3); self.cov_T = z(3); self.cov_n = z(2); self.cov_low = z()
        self.td_t = torch.full((n, 2), 600.0, device=dv); self.down_prev = torch.ones(n, 2, device=dv); self.fly_ema = z()  # (the run: decisions since each foot last came down, the feet down last decision, the share of the last second in the air)
        self.hand_off = torch.zeros(n, dtype=torch.bool, device=dv); self.cov_expo = z(); self.cov_set = torch.zeros(n, dtype=torch.bool, device=dv); self.cov_since = torch.zeros(n, dtype=L_, device=dv); self.cov_pen = z(); self.cov_x = z(); self.cov_gap = z(); self.cov_clear = torch.ones(n, dtype=torch.bool, device=dv); self.cov_log = [0.0, 0.0, 0.0, 0.0, 0.0, 0.0]
        self.pick_body = torch.zeros(n, dtype=torch.bool, device=dv); self.pick_off = z(3); self.pick_anchor = torch.zeros(n, dtype=L_, device=dv); self.reach_n = 0; self.reach_ok = 0; self.reach_r = REACH_R0; self.reach_cn = 0; self.reach_cok = 0; self.reach_ra = 0.15; self.reach_an = 0; self.reach_aok = 0; self.reach_can = 0; self.reach_caok = 0; self.pick_dprev = z(); self.pick_prev = torch.zeros(n, dtype=torch.bool, device=dv); self.reach_latch = z(); self.draw_back = torch.zeros(n, dtype=torch.bool, device=dv); self.draw_gprev = z(); self.draw_prog = z()
        self.pick_turn = torch.zeros(n, dtype=torch.bool, device=dv); self.pick_rot = torch.zeros(n, dtype=torch.bool, device=dv); self.pick_q = z(4); self.pick_q[:, 0] = 1; self.pick_ang = z(); self.turn_tol = TURN_TOL0; self.turn_n = 0; self.turn_ok = 0
        self.pick_x0 = z(2); self.pick_depth = z(); self.pick_low = PICK_LOW0; self.pick_islow = torch.zeros(n, dtype=torch.bool, device=dv); self.low_n = 0; self.low_ok = 0; self.pick_grace = torch.zeros(n, dtype=L_, device=dv); self.pick_got = z(); self.pick_d = z(); self.pick_auto = True; self.pick_n = 0; self.pick_ok = 0
        self.holst = torch.zeros(n, dtype=torch.bool, device=dv); self.hol_ang = z(); self.hol_n = 0; self.hol_ok = 0
        self.draw = torch.zeros(n, dtype=torch.bool, device=dv); self.draw_gap = z(); self.draw_join = z(); self.pick_arms = True; self.draw_n = 0; self.draw_ok = 0; self.look_deg = 0.0; self.trig_draw = True; self.pick_wait = torch.zeros(n, dtype=torch.bool, device=dv); self.jog_level = 0.0; self.jog_e = 0.0; self.jog_c = 0; self.jog_ratio = 0.0  # (asked and picked up, counted since the trainer last read them)
        self.aimw = z(3); self.taim = torch.zeros(n, dtype=L_, device=dv); self.twant = torch.zeros(n, dtype=L_, device=dv); self.asked = torch.zeros(n, dtype=L_, device=dv)
        # shooting: a shot asked for, how close it must be (rad), the gun's cycle left (decisions), its recoil
        self.tlevel = z(); self.hit_aim = torch.zeros(n, dtype=torch.bool, device=dv); self.hold_tol = False; self.dry_t = torch.zeros(n, dtype=torch.long, device=dv); self.free_turn = False; self.ready = torch.ones(n, dtype=torch.bool, device=dv); self.tready = torch.zeros(n, dtype=torch.long, device=dv); self.aim_yaw, self.aim_pitch = 1.2, 0.6  # (the most a drawn aim is off the heading, rad: tools narrow it)  # (hold_tol: the levels stay put and the tolerance is the one drawn, for tools)
        self.want = torch.zeros(n, dtype=torch.bool, device=dv); self.tol = z() + TOL[1]; self.cool = torch.zeros(n, dtype=L_, device=dv); self.recoil = z(); self.r_gun = z(); self.latch = z(); self.since_shot = torch.full((n,), 10 ** 6, dtype=L_, device=dv)
        # stuck: where it was, and how far it had been told, at the last check
        self.pmark = z(); self.dmark = z()
        self.ms = {k: z() for k in self.MS}
        # what the captured physics reads (tensors only: a number read inside the graph is frozen at capture)
        rad = lambda g, c, k: [math.radians(STOPS[nm][c][k]) if nm in STOPS else (-1e3 if k == 0 else 1e3) for nm in self.jn_b]
        self.stop_lo = torch.tensor([rad(0, c, 0) for c in range(3)], device=dv).T.contiguous(); self.stop_hi = torch.tensor([rad(0, c, 1) for c in range(3)], device=dv).T.contiguous()
        self.stop_k = torch.tensor([STOPS[nm][3] if nm in STOPS else 0.0 for nm in self.jn_b], device=dv)[:, None]; self.stop_c = torch.tensor([STOPS[nm][4] if nm in STOPS else 0.0 for nm in self.jn_b], device=dv)[:, None]
        self.sh = torch.tensor([self.jn_b.index('uarmL'), self.jn_b.index('uarmR')], device=dv)
        self.inw = torch.tensor([[1.0, 0.0, 0.0], [-1.0, 0.0, 0.0]], device=dv)  # (toward the body's middle: the left arm's, the right's)
        self.down = torch.tensor([0.0, -1.0, 0.0], device=dv); self.fwd = torch.tensor([0.0, 0.0, -1.0], device=dv)
        self.S = dict(th=z(len(self.H)), tb=z(len(self.B), 4), kh=z(len(self.H)), kb=z(len(self.B)), fh=z(len(self.H)), fb=z(len(self.B)),
                      assist=z(), pull=z(), stop=z(), stop2=z(), fp=z(3), fc=z(3), rg=z(6), rp=z(6), vgoal=z(3), yq=z(4), work=z(), effort=z(), ankle=z())

    def set_stage(self, stage, assist=None):
        self.stage = stage; self.st = STAGES[stage]
        if hasattr(self, 'S'): self.S['stop'][:] = 1.0 if self.st.get('stops') else 0.0; self.S['stop2'][:] = 1.0 if self.st.get('armstops') else 0.0
        if assist is not None: self.assist = float(assist)
        elif not hasattr(self, 'assist'): self.assist = 1.0

    def _rand(self, *s):
        return torch.rand(*s, device=self.dev, generator=self.gen)

    def _commands(self, idx):
        """New commands for these envs (§4.1): forward speed, side speed and turn rate; a share told to stand still."""
        k, st = idx.numel(), self.st
        still = self._rand(k) < st['still']
        dep = torch.where(self._rand(k) < st.get('crouch', 0.0), self._rand(k), torch.zeros(k, device=self.dev))
        if st.get('omni'):
            ahead = self._rand(k) < 0.5
            th = torch.where(ahead, (self._rand(k) * 2 - 1) * 0.5, (self._rand(k) * 2 - 1) * math.pi)  # (from straight ahead, + to the right)
            cs, sn = th.cos(), th.sin()
            a_ = torch.where(cs > 0, torch.full_like(cs, st['vmax']), torch.full_like(cs, st['vback']))
            r = 1 / ((cs / a_) ** 2 + (sn / st['vside']) ** 2).sqrt()                   # (the ellipse's reach that way)
            sp = r * (st['vmin'] / r + (1 - st['vmin'] / r).clamp_min(0) * self._rand(k)) * (1 - 0.5 * dep)
            spin = self._rand(k) < st['spin']
            sp = torch.where(spin, torch.zeros_like(sp), sp)
            v, sd = sp * cs, sp * sn
            tr = torch.where(spin | (self._rand(k) < 0.5), (self._rand(k) * 2 - 1) * st['turn'], torch.zeros_like(sp))
        else:
            v = (st['vmin'] + (st['vmax'] - st['vmin']) * self._rand(k)) * (1 - 0.5 * dep)
            sd = (self._rand(k) * 2 - 1) * st['side']; tr = (self._rand(k) * 2 - 1) * st['turn']
        jg = torch.zeros(k, dtype=torch.bool, device=self.dev)
        if st.get('jog'):
            jg = ~still & (self._rand(k) < st.get('runshare', 0.9 if st.get('run') else 0.6)) & ((self.kind[idx] == 0) if self.terrain else True)
            jv_ = JOG0 + (st['jog'] - JOG0) * (self.jog_level * self._rand(k) + 0.1).clamp(max=1.0)
            v = torch.where(jg, jv_, v); sd = torch.where(jg, torch.zeros_like(sd), sd); tr = torch.where(jg, (self._rand(k) * 2 - 1) * (1.0 if st.get('brisk') else 0.5), tr); dep = torch.where(jg, torch.zeros_like(dep), dep)
        if st.get('long') and self.terrain:  # (a storey's flight: straight up or down it, most of the time, as the game sends them)
            lg = (self.kind[idx] >= len(KINDS)) & (self._rand(k) < 0.85); v = torch.where(lg, 0.5 + 0.6 * self._rand(k), v); sd = torch.where(lg, torch.zeros_like(sd), sd); dep = torch.where(lg, dep * 0.5, dep); still = still & ~lg
        c = torch.stack([v, sd, tr], -1) * (~still)[:, None]
        self.cmd[idx] = c; self.still[idx] = still.float(); self.depth[idx] = dep
        if st.get('brisk'): self.led_on[idx] = (c[:, 2].abs() > 0.3) & (self._rand(k) < 0.6); self.led[idx] = -c[:, 2].sign() * LED * self._rand(k)  # (an aim's yaw is + to the right, a turn + to the left)
        self.lean[idx] = torch.where((self._rand(k) < st.get('lean', 0.0)) & ~jg, self._rand(k) * 2 - 1, torch.zeros(k, device=self.dev))
        # the clock (§4.3): a stride a cycle, quicker the faster (about 1 Hz, 2 steps a second, at 1.3 m/s)
        self.freq[idx] = self.clock(c)
        self.tcmd[idx] = (180 + 180 * self._rand(k)).long()  # (3 to 6 s)

    # ---- the magazines as bodies (mags=True, for tools)
    def _mag_rel(self, b1, k, idx):
        """Magazine k's place and turn in body b1's frame, now."""
        mb = self.bid[f'mag{k}']; q1 = self.xquat[idx, b1]
        return qrot(qconj(q1), self.xpos[idx, mb] - self.xpos[idx, b1]), qmul(qconj(q1), self.xquat[idx, mb])

    def _eq_on(self, name, idx, on):
        e = self.eq.clone(); e[idx, self.eqi[name]] = bool(on); self.eq[:] = e

    def mag_put(self, k, idx, p, q):
        """Magazine k of these walkers set down at p, turned q (world), still."""
        a, v, mb = self.mag_qa[k], self.mag_da[k], self.bid[f'mag{k}']
        qp = self.qpos[idx]; qp[:, a:a + 3] = p; qp[:, a + 3:a + 7] = q; self.qpos[idx] = qp; qv = self.qvel[idx]; qv[:, v:v + 6] = 0; self.qvel[idx] = qv
        xp = self.xpos[idx]; xp[:, mb] = p; self.xpos[idx] = xp; xq = self.xquat[idx]; xq[:, mb] = q; self.xquat[idx] = xq  # (so that what is asked next sees it there)

    def mag_weld(self, k, name, idx, on=True, exact=False):
        """Magazine k welded: 'grip' (in the left hand), 'pouch' (on the chest), 'latch' (in the gun), as it lies now; exact: as seated."""
        b1 = self.bid[dict(grip='handL', pouch='chest', latch='gun')[name]]; e = self.eqi[f'mag{k}_{name}']
        if on:
            rp, rq = self._mag_rel(b1, k, idx); A = torch.tensor(MAGC, device=self.dev).expand(len(idx), 3)
            if exact: rp = torch.zeros_like(rp); rq = torch.zeros_like(rq); rq[:, 0] = 1
            dd = self.eqd[idx]; dd[:, e, 0:3] = A; dd[:, e, 3:6] = rp + qrot(rq, A); dd[:, e, 6:10] = rq; dd[:, e, 10] = 1.0; self.eqd[idx] = dd
        self._eq_on(f'mag{k}_{name}', idx, on)

    def mag_pin(self, k, name, idx, on=True):
        """Magazine k pinned: 'ball' (to the left palm, where the palm is on it now) or 'lip' (its front lip to the gun's, two points across: a hinge)."""
        mb = self.bid[f'mag{k}']
        if name == 'ball':
            e = self.eqi[f'mag{k}_ball']
            if on:
                dd = self.eqd[idx]; dd[:, e, 0:3] = torch.tensor([0.0, -0.06, 0.0], device=self.dev); dd[:, e, 3:6] = qrot(qconj(self.xquat[idx, mb]), self._palm()[idx, 0] - self.xpos[idx, mb]); self.eqd[idx] = dd
            self._eq_on(f'mag{k}_ball', idx, on)
        else:
            for sgn, nm in ((-1.0, 'lipa'), (1.0, 'lipb')):
                e = self.eqi[f'mag{k}_{nm}']; P = torch.tensor([MAGLIP[0] + 0.02 * sgn, MAGLIP[1], MAGLIP[2]], device=self.dev)
                if on: dd = self.eqd[idx]; dd[:, e, 0:3] = P; dd[:, e, 3:6] = P; self.eqd[idx] = dd
                self._eq_on(f'mag{k}_{nm}', idx, on)

    def mag_seat(self, k, idx):
        """Magazine k seated in these walkers' rifles and latched, nothing else holding it."""
        self.mag_put(k, idx, self.xpos[idx, self.gun], self.xquat[idx, self.gun])
        for nm in ('grip', 'pouch'): self.mag_weld(k, nm, idx, False)
        self.mag_pin(k, 'ball', idx, False); self.mag_pin(k, 'lip', idx, False); self.mag_weld(k, 'latch', idx, True, exact=True)

    def mag_rock(self, k):
        """How far magazine k is rocked out of the gun about the front lip (rad), and its lip's distance from the gun's (m)."""
        mb = self.bid[f'mag{k}']; q = qmul(qconj(self.xquat[:, self.gun]), self.xquat[:, mb]); q = torch.where(q[:, :1] < 0, -q, q); L = torch.tensor(MAGLIP, device=self.dev).expand(self.n, 3)
        return 2 * torch.atan2(q[:, 1], q[:, 0]), (self.xpos[:, self.gun] + qrot(self.xquat[:, self.gun], L) - self.xpos[:, mb] - qrot(self.xquat[:, mb], L)).norm(dim=-1)

    def _palm(self):
        """The palms' centres ([n, 2, 3]: left, right)."""
        hb = [self.bid['handL'], self.bid['handR']]
        return self.xpos[:, hb] + qrot(self.xquat[:, hb], torch.tensor([0.0, -0.06, 0.0], device=self.dev).expand(self.n, 2, 3))

    def ask_pick(self, m, hand, loc, secs=None):
        """These walkers (a mask) told to pick up: the hand (-1 left, 1 right), the point in the heading frame from the pelvis
        on the ground under it (x right, y above the ground there, z: -z ahead). They are told to stand."""
        n = self.n; _, yq = self._heading()
        w = self.qpos[:, 0:3] + qrot(yq, loc * torch.tensor([1.0, 0.0, 1.0], device=self.dev))
        w[:, 1] = self._ground(w[:, 0:1], w[:, 2:3])[:, 0] + loc[:, 1]
        self.pick_x0 = torch.where(m[:, None], self.qpos[:, [0, 2]], self.pick_x0); self.pick_wait = self.pick_wait | m; self.pick_body = self.pick_body & ~m; self.pick_prev = self.pick_prev & ~m
        # (a crouch told with it, as the game does: none for an item PICK_HIGH up or more, the deepest for one on the ground)
        hi_ = GRAB_HIGH if self.st.get('grab') else PICK_HIGH
        self.pick_depth = torch.where(m, ((hi_ - loc[:, 1]) / (hi_ - 0.15)).clamp(0, 1), self.pick_depth); self.depth = torch.where(m, self.pick_depth, self.depth)
        self.pick_p = torch.where(m[:, None], w, self.pick_p); self.pick_hand = torch.where(m, hand, self.pick_hand); self.pick = self.pick | m; self.pick_near = torch.where(m, 0, self.pick_near)
        self.tpick = torch.where(m, (240 + 120 * self._rand(n)).long() if secs is None else torch.full_like(self.tpick, int(secs / DT)), self.tpick)
        self.cmd = torch.where(m[:, None], torch.zeros_like(self.cmd), self.cmd); self.still = torch.where(m, 1.0, self.still); self.lean = torch.where(m, 0.0, self.lean); self.tcmd = torch.where(m, self.tcmd.clamp_min(420), self.tcmd)
        self._let_go(m); self.pick_n += int(m.sum())

    def _arm_inside(self):
        """How far (m, summed) the forearms and hands are inside the body: five points an arm (two along the forearm, the wrist,
        the palm, the fingers) against the trunk (pelvis, waist, chest), the head and the legs, each as its capsule. The model's
        arms collide with nothing but the floor. The first INSIDE_FREE m is free: an arm hanging at the side is 2 cm into the
        pelvis's capsule, and a palm on a point of the body lies against it."""
        n, B = self.n, self.bid; f3 = lambda v: torch.tensor(v, device=self.dev).expand(n, 3)
        P = lambda b, v: self.xpos[:, B[b]] + qrot(self.xquat[:, B[b]], f3(v))
        pts, rad = [], []
        for sd in 'LR':
            for b, y, r in (('farm' + sd, -0.09, 0.042), ('farm' + sd, -0.18, 0.042), ('hand' + sd, 0.0, 0.042), ('hand' + sd, -0.035, 0.02), ('hand' + sd, -0.09, 0.02)):
                pts.append(P(b, (0.0, y, 0.0))); rad.append(r)
        p = torch.stack(pts, 1); pr = torch.tensor(rad, device=self.dev)[None]
        caps = [(P('pelvis', (-0.1, 0.0, 0.0)), P('pelvis', (0.1, 0.0, 0.0)), 0.1), (P('pelvis', (0.0, 0.0, 0.0)), P('chest', (0.0, 0.06, 0.0)), 0.1), (P('chest', (0.0, 0.06, 0.0)), P('chest', (0.0, 0.24, 0.0)), 0.15),
                (P('neck', (0.0, 0.19, 0.0)), P('neck', (0.0, 0.19, 0.0)), 0.11)]
        for sd in 'LR': caps += [(P('thigh' + sd, (0.0, 0.0, 0.0)), P('thigh' + sd, (0.0, -0.44, 0.0)), 0.07), (P('shin' + sd, (0.0, 0.0, 0.0)), P('shin' + sd, (0.0, -0.36, 0.0)), 0.052)]
        deep = torch.zeros(n, p.shape[1], device=self.dev)
        for a, b, r in caps:
            ab = (b - a)[:, None]; t = (((p - a[:, None]) * ab).sum(-1) / (ab * ab).sum(-1).clamp_min(1e-8)).clamp(0, 1)
            deep = torch.maximum(deep, (r + pr - INSIDE_FREE - (p - a[:, None] - t[..., None] * ab).norm(dim=-1)).clamp_min(0))
        return deep.view(n, 2, 5).sum(-1)  # (the left arm's, the right's)

    def _body_pts(self):
        """The points on the body asked for, where they are now."""
        ar = torch.arange(self.n, device=self.dev); b = torch.where(self.pick_anchor == 2, torch.where(self.pistol, self.pist, self.gun), torch.where(self.pick_anchor == 1, self.bid['chest'], self.bid['pelvis']))  # (2: the gun's own frame)
        self.pick_p = torch.where((self.pick & self.pick_body)[:, None], self.xpos[ar, b] + qrot(self.xquat[ar, b], self.pick_off), self.pick_p)

    def _rr(self):
        """How near counts as there, a walker: a point on the body (the armed's own radius with pouch), an item."""
        rb = torch.where(self.armed & bool(self.st.get('pouch')), self.reach_ra, self.reach_r) if self.st.get('pouch') else torch.full((self.n,), float(self.reach_r), device=self.dev)
        return torch.where(self.pick_body, rb, torch.full_like(rb, PICK_R))

    def _let_go(self, m):
        """The armed among these: the left hand off the gun (the rifle's forend, the pistol's grip), what the gun's terms paid held (reach_latch)."""
        let = m & self.armed
        if bool(let.any()):
            e = self.eq.clone(); e[let & self.pistol, 1] = 0; e[let & ~self.pistol, 0] = 0; self.eq[:] = e; self.draw = self.draw & ~let
            self.reach_latch = torch.where(let, self.r_gun, self.reach_latch); self.hand_off = self.hand_off | let

    def _anchor_q(self):
        """The turn of the body each walker's point is on (the pelvis, the chest, its gun)."""
        ar = torch.arange(self.n, device=self.dev); b = torch.where(self.pick_anchor == 2, torch.where(self.pistol, self.pist, self.gun), torch.where(self.pick_anchor == 1, self.bid['chest'], self.bid['pelvis']))
        return self.xquat[ar, b]

    def _hand_q(self):
        ar = torch.arange(self.n, device=self.dev); return self.xquat[ar, torch.where(self.pick_hand > 0, self.bid['handR'], self.bid['handL'])]

    def _turn_left(self):
        """What is left of the hand's turn asked: a rotation vector in the hand's frame (zero where none is asked)."""
        q = qmul(qconj(self._hand_q()), qmul(self._anchor_q(), self.pick_q)); q = torch.where(q[:, :1] < 0, -q, q)
        return rotvec(q) * (self.pick & self.pick_rot).float()[:, None]

    def ask_turn(self, m, q):
        """These walkers, a reach asked of them already (ask_reach): the hand's turn too, q in the frame of the body the point is on."""
        self.pick_q = torch.where(m[:, None], q, self.pick_q); self.pick_rot = self.pick_rot | (m & self.pick); self.pick_turn = self.pick_turn & ~m; self.pick_near = torch.where(m, 0, self.pick_near)

    def ask_reach(self, m, hand, anchor, off, secs=None):
        """These walkers (a mask) told to put a hand (-1 left, 1 right) on a point of their own body: anchor 0 the pelvis, 1 the
        chest; off the point in that body's frame (x right, y up, -z ahead). Nothing else they are told changes. A pistol's
        holder's left hand is let go of the gun (and is to come back to it when the request ends, _picks)."""
        n = self.n
        self.pick_body = self.pick_body | m; self.pick_prev = self.pick_prev & ~m; self.reach_latch = torch.where(m, self.r_gun, self.reach_latch); self.pick_wait = self.pick_wait & ~m; self.pick_islow = self.pick_islow & ~m
        self.pick_off = torch.where(m[:, None], off, self.pick_off); self.pick_anchor = torch.where(m, anchor, self.pick_anchor)
        self.pick_depth = torch.where(m, torch.zeros_like(self.pick_depth), self.pick_depth)
        self.pick_hand = torch.where(m, hand, self.pick_hand); self.pick = self.pick | m; self.pick_near = torch.where(m, 0, self.pick_near); self.pick_turn = self.pick_turn & ~m; self.pick_rot = self.pick_rot & ~m
        self.holst = torch.where(m, self.armed & self.pistol & (self.pick_hand > 0), self.holst)  # (the gun hand's: the pistol to its holster)
        self.tpick = torch.where(m, torch.where(self.armed & bool(self.st.get('pouch')), 240 + 120 * self._rand(n), 120 + 120 * self._rand(n)).long() if secs is None else torch.full_like(self.tpick, int(secs / DT)), self.tpick)
        self._let_go(m)
        if self.st.get('grab'):  # (told to stand, as for a point in the world)
            self.pick_x0 = torch.where(m[:, None], self.qpos[:, [0, 2]], self.pick_x0); self.pick_wait = self.pick_wait | m
            self.cmd = torch.where(m[:, None], torch.zeros_like(self.cmd), self.cmd); self.still = torch.where(m, 1.0, self.still); self.lean = torch.where(m, 0.0, self.lean); self.tcmd = torch.where(m, self.tcmd.clamp_min(420), self.tcmd)
        self.pick_n += int(m.sum()); self.reach_n += int(m.sum()); self._body_pts()

    def _picks(self):
        """Picking up: the item taken when the palm has been on it PICK_T decisions, the request dropped when its time is out; new requests."""
        n = self.n; self.tpick -= 1; self.pick_grace = (self.pick_grace - 1).clamp_min(0)
        self.pick_near = torch.where(self.pick & (self.pick_d < self._rr()) & (~self.holst | (self.hol_ang < HOL_ANG)) & (~self.pick_rot | (self.pick_ang < self.turn_tol)), self.pick_near + 1, torch.zeros_like(self.pick_near))
        go = self.pick & self.pick_turn & (self.pick_near >= PICK_T)  # (on the point, a turn to come: asked now, the turn it has and 15-45 degrees more)
        if bool(go.any()):
            ax = self._rand(self.n, 3) * 2 - 1; ax = ax / ax.norm(dim=-1, keepdim=True).clamp_min(1e-6); an = (15 + 30 * self._rand(self.n)) * (math.pi / 180)
            dq = torch.cat([torch.cos(an / 2)[:, None], ax * torch.sin(an / 2)[:, None]], -1); q_ = qmul(qmul(qconj(self._anchor_q()), self._hand_q()), dq)
            self.pick_q = torch.where(go[:, None], q_, self.pick_q); self.pick_rot = self.pick_rot | go; self.pick_turn = self.pick_turn & ~go
            self.pick_near = torch.where(go, 0, self.pick_near); self.tpick = torch.where(go, self.tpick.clamp_min(120), self.tpick); self.pick_ang = torch.where(go, an, self.pick_ang)
        got = self.pick & (self.pick_near >= PICK_T); end = got | (self.pick & (self.tpick <= 0))
        self.pick_got = got.float(); self.pick_ok += int(got.sum()); self.reach_ok += int((got & self.pick_body).sum())
        self.turn_ok += int((got & self.pick_rot).sum()); self.turn_n += int((end & self.pick_rot).sum())
        if self.turn_n >= 2000 and not self.hold:
            if self.turn_ok > 0.5 * self.turn_n: self.turn_tol = max(self.st.get('tolmin', TURN_TOL), self.turn_tol - 0.05)
            self.turn_n = self.turn_ok = 0
        self.pick_rot = self.pick_rot & ~end; self.pick_turn = self.pick_turn & ~end
        self.hol_ok += int((got & self.holst).sum()); self.hol_n += int((end & self.holst).sum()); self.holst = self.holst & ~end
        back = end & self.armed & self.hand_off; self.hand_off = self.hand_off & ~end  # (the hand that left the gun: back to it)
        if bool(back.any()): self.draw = self.draw | back; self.draw_n += int(back.sum())
        was_back = self.draw_back.clone(); self.draw_back = self.draw_back | back
        grab = bool(self.st.get('grab')); wend = end & (~self.pick_body | grab)
        self.reach_cok += int((got & self.pick_body & ~self.armed).sum()); self.reach_cn += int((end & self.pick_body & ~self.armed).sum())
        ab = self.pick_body & self.armed; self.reach_aok += int((got & ab).sum()); self.reach_an += int((end & ab).sum()); self.reach_caok += int((got & ab).sum()); self.reach_can += int((end & ab).sum())
        if self.reach_can >= 2000 and not self.hold:  # (the armed's radius: 1 cm in when half of the last 2,000 got there)
            if self.reach_caok > 0.5 * self.reach_can: self.reach_ra = max(self.st.get('rmin', PICK_R), self.reach_ra - 0.01)  # (rmin, a key: reach19's 4 cm)
            self.reach_can = self.reach_caok = 0
        if self.reach_cn >= 2000 and not self.hold:
            if self.reach_cok > 0.5 * self.reach_cn: self.reach_r = max(PICK_R, self.reach_r - 0.01)
            self.reach_cn = self.reach_cok = 0
        if self.pick_auto and self.pick_arms and self.st.get('shoot') and self.st.get('take', True):  # (a pistol picked up)
            take = got & (self.pick_hand > 0) & ~self.armed & (self._rand(n) < 0.5) & ~(self.pick_body & bool(self.st.get('sc2')))
            if bool(take.any()): self._take(take.nonzero().squeeze(-1))
        hl = self.bid['handL']; sup = self.xpos[:, self.pist] + qrot(self.xquat[:, self.pist], self.g_psup)
        sup = torch.where(self.pistol[:, None], sup, self.xpos[:, self.gun] + qrot(self.xquat[:, self.gun], torch.stack([torch.full_like(self.g_sup, RSUP[0]), self.g_supy, -self.g_sup], -1)))
        gap = (self.xpos[:, hl] + qrot(self.xquat[:, hl], torch.tensor([0.0, -0.035, 0.0], device=self.dev).expand(n, 3)) - sup).norm(dim=-1)
        join = self.draw & (gap < DRAW_R)
        if bool(join.any()):
            e = self.eq.clone(); e[join & self.pistol, 1] = 1; e[join & ~self.pistol, 0] = 1; self.eq[:] = e; self.draw_ok += int(join.sum())
        self.draw = self.draw & ~join; self.draw_join = join.float(); self.draw_gap = torch.where(self.draw, gap, torch.zeros_like(gap))
        self.draw_back = self.draw_back & self.draw
        self.draw_prog = torch.where(self.draw_back & was_back, (self.draw_gprev - gap).clamp(-0.1, 0.1), torch.zeros_like(gap)); self.draw_gprev = gap
        # (the low items come down as they are picked up: walk26f, given them on the ground from the start, picked up none, the palm 14 cm
        # off, and learned nothing from them but the way toward: from PICK_LOW0 up, 2 cm lower each time 4 in 10 of the last 2,000 are got)
        self.low_ok += int((got & self.pick_islow).sum()); self.low_n += int((end & self.pick_islow).sum())
        if self.low_n >= 2000 and not self.hold:
            if self.low_ok > 0.4 * self.low_n: self.pick_low = max(0.04, self.pick_low - 0.02)
            self.low_n = self.low_ok = 0
        self.pick = self.pick & ~end; self.pick_grace = torch.where(wend, 90, self.pick_grace); wp = self.pick & (~self.pick_body | grab)
        self.depth = torch.where(wend, torch.zeros_like(self.depth), torch.where(wp, self.pick_depth, self.depth))  # (the crouch held while asked; told to stand after)
        self.tpick = torch.where(end, ((120 + 180 * self._rand(n)) if self.st.get('often') else (300 + 420 * self._rand(n))).long(), self.tpick)  # (5-12 s to the next; grabbing alone, 2-5)
        self.tcmd = torch.where(wend, self.tcmd.clamp_max(90), self.tcmd)
        if not self.pick_auto: return
        near = bool(self.st.get('near'))
        ag = bool(self.st.get('armgrab'))
        can = ~self.armed | (((self.pistol | ag) & (((self.eq[:, 1] > 0) | ((self.eq[:, 0] > 0) & ag)) & ~self.draw | (self.draw & bool(self.st.get('regrab'))))) if near and (not self.st.get('grab') or ag) else False)
        m = ~self.pick & ~end & (self.tpick <= 0) & can & (self.pick_grace <= 0)
        self.tpick = torch.where(~self.pick & ~m & (self.tpick <= 0), 120, self.tpick)  # (the armed: asked nothing)
        if not bool(m.any()): return
        hand = torch.where((self._rand(n) < 0.5) | self.armed, -1.0, 1.0)
        if near:
            body = m & ((self.armed & ((self._rand(n) < 0.85) | (not ag))) | (~self.armed & (self._rand(n) < 0.5))); anchor = (self._rand(n) < 0.5).long()
            # (round the body from 30 degrees across the front to the hand's side and behind: to 170 degrees at the pelvis, 100 at the
            # chest; 16-24 cm from its axis; from mid thigh to the belt, or the chest's height)
            a = (self._rand(n) * torch.where(anchor > 0, 130.0, 200.0) - 30.0) * (math.pi / 180) * hand; rr = 0.16 + 0.08 * self._rand(n)
            y = torch.where(anchor > 0, -0.05 + 0.3 * self._rand(n), -0.22 + 0.34 * self._rand(n))
            off = torch.stack([rr * a.sin(), y, -rr * a.cos()], -1)
            if ag:  # (the gun's magazine well, a quarter of the armed's)
                gp_ = body & self.armed & (self._rand(n) < 0.25); anchor = torch.where(gp_, 2, anchor)
                off = torch.where(gp_[:, None], torch.where(self.pistol[:, None], torch.tensor(PMAG, device=self.dev).expand(n, 3), self.g_mag) + 0.01 * (self._rand(n, 3) * 2 - 1), off)
            if self.st.get('pouch'):  # (the armed's: a chest pouch and a belt pouch a quarter each, as walktests/reach.json asks; the well 22 in 100 more)
                u = self._rand(n); am = body & self.armed; r3 = self._rand(n, 3); cp = am & (u < 0.25); bp = am & (u >= 0.25) & (u < 0.5); gp2 = am & (u >= 0.5) & (u < 0.5 + self.st.get('well', 0.22))  # (well: the well's share, a key)
                anchor = torch.where(cp, 1, torch.where(bp, 0, torch.where(gp2, 2, anchor)))
                off = torch.where(cp[:, None], torch.stack([-0.1 + 0.2 * r3[:, 0], 0.15 * r3[:, 1], torch.full((n,), -0.18, device=self.dev)], -1), off)
                off = torch.where(bp[:, None], torch.stack([torch.full((n,), -0.2, device=self.dev), -0.05 + 0.1 * r3[:, 1], -0.05 + 0.1 * r3[:, 2]], -1), off)
                off = torch.where(gp2[:, None], torch.where(self.pistol[:, None], torch.tensor(PMAG, device=self.dev).expand(n, 3), self.g_mag) + 0.01 * (r3 * 2 - 1), off)
            if self.st.get('wide'):  # (reach19 on: the armed's off hand anywhere, this share of its requests (a key): six in ten about the gun, in its own
                # frame (a rifle: 12 cm either side, 25 below to 15 above the bore, 5 behind the receiver's rear to 45 ahead; a pistol: 10 either
                # side, 20 below to 10 above, 5 behind to 20 ahead), the rest before the chest (30 cm to the hand's side to 25 across, 10 below
                # to 35 above its joint, 15-45 ahead). The reload's way over the rifle to the far side's handle stalled 10 cm off, never asked)
                wd = body & self.armed & (self._rand(n) < self.st['wide']); r3 = self._rand(n, 3); wg = wd & (self._rand(n) < 0.6); wc = wd & ~wg
                lo = torch.where(self.pistol[:, None], torch.tensor([-0.10, -0.20, -0.20], device=self.dev), torch.tensor([-0.12, -0.25, -0.45], device=self.dev))
                hi = torch.where(self.pistol[:, None], torch.tensor([0.10, 0.10, 0.05], device=self.dev), torch.tensor([0.12, 0.15, 0.05], device=self.dev))
                anchor = torch.where(wg, 2, torch.where(wc, 1, anchor)); off = torch.where(wg[:, None], lo + (hi - lo) * r3, off)
                off = torch.where(wc[:, None], torch.stack([-0.30 + 0.55 * r3[:, 0], -0.10 + 0.45 * r3[:, 1], -0.15 - 0.30 * r3[:, 2]], -1), off)
            if self.st.get('holster'):  # (a pistol to its holster, the gun hand: see HOL_ANG)
                hp = body & self.armed & self.pistol & (self._rand(n) < 0.35); r3 = self._rand(n, 3)
                hand = torch.where(hp, 1.0, hand); anchor = torch.where(hp, 0, anchor)
                off = torch.where(hp[:, None], torch.stack([0.22 + 0.05 * r3[:, 0], -0.2 + 0.2 * r3[:, 1], -0.04 + 0.1 * r3[:, 2]], -1), off)
            if bool(body.any()):
                self.ask_reach(body, hand, anchor, off)
                if self.st.get('turn') and self.st.get('hrot'): self.pick_turn = self.pick_turn | (body & self.armed & (hand < 0) & (self._rand(n) < self.st['turn']))
            m = m & ~body
            if not bool(m.any()): return
        # (walk27 on: wider. walk26f got 1 of 9 at the ends of its reach and by the chest: from 46 degrees across the body to 80 out to
        # the hand's side; 0.25-0.65 m off, three in ten of them in the far 15 cm; half of the others up to 1.35 m, and from chest
        # height (0.9 m up) as near as 0.2 m, 5 cm off the chest)
        th = (self._rand(n) * 2.2 - 0.8) * hand; r = torch.where(self._rand(n) < 0.3, 0.5 + 0.15 * self._rand(n), 0.25 + 0.4 * self._rand(n))   # (from straight ahead, + to the right)
        high = near and not grab; low = (self._rand(n) < 0.5) & (not high); hgt = torch.where(low, self.pick_low + 0.11 * self._rand(n), (0.5 + 0.85 * self._rand(n)) if high else (0.15 + 1.2 * self._rand(n)))
        if grab:  # (reach4: with the low items down at 4 cm, 15-50 cm was 7 in 100 requests: half of the low ones from where they are up to 40 cm)
            hgt = torch.where(low & (self._rand(n) < 0.5), self.pick_low + (0.4 - self.pick_low) * self._rand(n), hgt)
        r = torch.where((hgt > 0.9) & (self._rand(n) < 0.35), 0.2 + 0.1 * self._rand(n), r)
        if self.st.get('armgrab'):  # (the armed: a door's handle, the left hand)
            am = self.armed; low = low & ~am; hgt = torch.where(am, 0.9 + 0.25 * self._rand(n), hgt); r = torch.where(am, 0.35 + 0.25 * self._rand(n), r); th = torch.where(am, (self._rand(n) * 1.6 - 0.6) * hand, th)
        self.pick_islow = torch.where(m, low, self.pick_islow)
        self.ask_pick(m, hand, torch.stack([r * th.sin(), hgt, -r * th.cos()], -1))

    def _take(self, idx):
        """These walkers have picked a pistol up: in the right hand from now, the arms where they are, the left hand free (draw)."""
        k = idx.numel(); kpi = 0.7 + 0.8 * self._rand(k)
        self.armed[idx] = True; self.pistol[idx] = True; self.gunkg[idx] = kpi
        bm = self.bmass[idx]; bm[:, self.pist] = kpi; self.bmass[idx] = bm
        bi = self.binert[idx]; bi[:, self.pist] = self.binert0[self.pist] * (kpi / self.pist_kg0)[:, None]; self.binert[idx] = bi
        lo, hi = math.log(RECOIL['pistol'][0]), math.log(RECOIL['pistol'][1]); self.recoil[idx] = torch.exp(lo + (hi - lo) * self._rand(k))
        self.cool[idx] = 0; self.since_shot[idx] = 10 ** 6; self.r_gun[idx] = 0; self.want[idx] = False; self.hit_aim[idx] = False; self.asked[idx] = 0
        self.draw[idx] = True; self.draw_n += k; self._aims(idx)

    def _react(self):
        """Stage 51: someone to shoot appears off the front; those who have one are told as the game's follower tells them (REACT)."""
        n, R, big = self.n, REACT, 10 ** 6; yaw, yq = self._heading(); wrap = lambda a: torch.remainder(a + math.pi, 2 * math.pi) - math.pi
        self.re_t -= 1; end = self.re_on & ((self.re_t <= 0) | (self.cov_kind > 0) | self.sc_on | self.pick)
        self.re_on = self.re_on & ~end
        for x in (self.tcmd, self.taim, self.twant, self.tready): x[:] = torch.where(end, 1, x)
        sh = float(self.st['react']); p = sh / (1 - sh) / 5.0 * DT
        new = ~self.re_on & ~end & self.armed & (self.cov_kind == 0) & ~self.sc_on & ~self.pick & ~self.hand_off & ~self.draw & (self.kind == 0) & (self._rand(n) < p)
        r = self._rand(n, 6); sp0 = torch.hypot(self.cmd[:, 0], self.cmd[:, 1])
        self.re_tg = torch.where(new, yaw + torch.where(r[:, 0] < 0.5, -1.0, 1.0) * (0.3 + (math.pi - 0.3) * r[:, 1]), self.re_tg); self.re_y0 = torch.where(new, yaw, self.re_y0)
        self.re_sp = torch.where(new, torch.where(r[:, 2] < 0.5, torch.zeros_like(sp0), torch.where(r[:, 2] < 0.75, sp0.clamp(max=0.5), sp0)), self.re_sp)
        self.re_pitch = torch.where(new, (r[:, 3] * 2 - 1) * 0.25, self.re_pitch); self.re_shoot = torch.where(new, r[:, 4] < 0.85, self.re_shoot)
        self.re_t = torch.where(new, ((3 + 4 * r[:, 5]) / DT).long(), self.re_t); self.re_on = self.re_on | new
        m = self.re_on
        if not bool(m.any()): return
        tg, y0, sp = self.re_tg, self.re_y0, self.re_sp; going = sp > 0; path = going & (sp > R['slow'][0] + R['slow'][1] * (-(y0 - tg).cos()).clamp_min(0))
        part = torch.where(path & (sp < 1.8), R['part'][0] * wrap(tg - y0).clamp(-R['part'][1], R['part'][1]), torch.zeros_like(sp))
        to = torch.where(path, y0 + part, tg); err = wrap(to - yaw); top = torch.where(going & (sp > 1), R['rate_going'], R['rate']); tr = (R['gain'] * err).clamp(-top, top)
        ea = err.abs(); s2 = torch.minimum(sp, torch.where(self.depth > 0.3, 1.2 - 0.5 * self.depth, 3.0)) * torch.where(ea > R['sharp'][0][0], R['sharp'][0][1], torch.where(ea > R['sharp'][1][0], R['sharp'][1][1], 1.0))
        al = wrap(y0 - yaw); f = (al.cos() * s2).clamp(-R['back'], 3.0); sd = (-al.sin() * s2).clamp(-R['sidle'], R['sidle']); sd = torch.where((sd.abs() > 0.05) & (f > 1.2), 0.5 * sd, sd)
        stood = ~going & (ea <= R['near']); cm = torch.stack([f, sd, tr], -1) * (~stood)[:, None].float()
        reach = torch.where(ea > R['near'], R['reach'][0], R['reach'][1]); o = wrap(tg - yaw); inr = o.abs() < reach; at = -torch.minimum(torch.maximum(o, -reach), reach)
        slow = torch.hypot(cm[:, 0], cm[:, 1]) <= 1.8; pa = torch.where(inr, self.re_pitch, torch.zeros_like(at))
        self.cmd = torch.where(m[:, None], cm, self.cmd); self.still = torch.where(m, (cm.abs().sum(-1) == 0).float(), self.still); self.lean = torch.where(m, torch.zeros_like(self.lean), self.lean)
        self.ready = torch.where(m, slow, self.ready); self.want = torch.where(m, self.re_shoot & slow & inr, self.want); self.led_on = self.led_on & ~m
        self.aimw = torch.where(m[:, None], qrot(yq, torch.stack([at.sin() * pa.cos(), pa.sin(), -at.cos() * pa.cos()], -1)), self.aimw)
        for x in (self.tcmd, self.taim, self.twant, self.tready): x[:] = torch.where(m, big, x)
        if not self.st.get('gait'): self.freq = torch.where(m, self.clock(self.cmd), self.freq)

    def _aims(self, idx):
        """New aim targets for these walkers: a direction in the world, within 70 degrees either side of where the walker
        faces now and 35 up or down (a quarter near straight ahead), held 0.5-3 s."""
        k = idx.numel()
        if k == 0: return
        near = self._rand(k) < 0.25
        ya = (self._rand(k) * 2 - 1) * torch.where(near, 0.2, 1.2).clamp(max=self.aim_yaw); pa = (self._rand(k) * 2 - 1) * torch.where(near, 0.15, 0.6).clamp(max=self.aim_pitch)
        _, yq = self._heading()
        v = torch.stack([ya.sin() * pa.cos(), pa.sin(), -ya.cos() * pa.cos()], -1)   # (+ya to the right)
        self.aimw[idx] = qrot(yq[idx], v)
        self.blur[idx] = (self._rand(k, 2) - 0.5) * 12 ** 0.5
        self.taim[idx] = (30 + 150 * self._rand(k)).long()
        if self.st.get('post'):  # (the cover of the run: once)
            nw = idx[~self.cov_set[idx]]; self.cov_set[idx] = True
            if nw.numel(): self._cover_new(nw)
        elif self.st.get('cover'): self._cover_new(idx)
        if self.st.get('shoot'):  # (held 1-5 s; a shot asked for 7 times in 10, with how close it must be; the request
            # also comes and goes inside the hold: step)
            self.taim[idx] = (60 + 240 * self._rand(k)).long()
            if not self.hold_tol:
                self.tlevel[idx] = (self.tlevel[idx] + torch.where(self.asked[idx] > 40, torch.where(self.hit_aim[idx], 0.05, -0.02), 0.0)).clamp(0, 1)
            self.hit_aim[idx] = False; self.asked[idx] = 0
            self.want[idx] = self.armed[idx] & (self._rand(k) < 0.7); self.twant[idx] = (50 + 150 * self._rand(k)).long()
            drawn = torch.exp(math.log(TOL[0]) + (math.log(TOL[1]) - math.log(TOL[0])) * self._rand(k))
            self.tol[idx] = drawn if self.hold_tol else (drawn * (1 + (TOL_EASY - 1) * (1 - self.tlevel[idx]))).clamp(max=TOL_MAX)

    def _cover_new(self, idx):
        """Cover for these walkers' new aims (stage 26): across the line to the threat, ahead of where each stands now."""
        k = idx.numel(); a = self.aimw[idx]; f = a * torch.tensor([1.0, 0.0, 1.0], device=self.dev); f = f / f.norm(dim=-1, keepdim=True).clamp_min(1e-6)
        u = self._rand(k) / self.st.get('covshare', 0.8) * 0.8; kind = torch.where(u < 0.4, 1, torch.where(u < 0.8, 2, 0)); side = torch.where(self._rand(k) < 0.5, -1.0, 1.0)
        o = self.qpos[idx, 0:3].clone(); o[:, 1] = self._ground(self.qpos[:, 0:1], self.qpos[:, 2:3])[idx, 0]
        self.cov_kind[idx] = kind; self.cov_side[idx] = side; self.cov_edge[idx] = side * (0.22 + 0.08 * self._rand(k)); self.cov_d[idx] = 0.4 + 0.5 * self._rand(k)
        self.cov_top[idx] = 1.3 + 0.2 * self._rand(k); self.cov_o[idx] = o; self.cov_f[idx] = f
        self.cov_T[idx] = self.qpos[idx, 0:3] + torch.tensor([0.0, 0.35, 0.0], device=self.dev) + a * (6 + 14 * self._rand(k))[:, None]
        self.cov_low[idx] = (self._rand(k) < self.st.get('cornerlow', 0.0)).float() * (0.5 + 0.5 * self._rand(k))  # (cornerlow: this share of the covers, a corner peeked from a crouch: 0.5-1.0 told hidden and out. armed6 told so: clear to shoot 87% at 1.0, 93% at 0.6, 98% as trained)
        self.cov_n[idx] = (self._rand(k, 2) * 2 - 1) * 0.15; self.taim[idx] = (240 + 240 * self._rand(k)).long()  # (the threat stays 4-8 s)
        if self.st.get('post'):
            self.cov_edge[idx] = side * (0.20 + 0.15 * self._rand(k)); self.cov_d[idx] = torch.where(self.pistol[idx], 0.5 + 0.4 * self._rand(k), 0.9 + 0.4 * self._rand(k))
            self.cov_T[idx] = o + torch.tensor([0.0, 1.0, 0.0], device=self.dev) * (1.0 + 0.6 * self._rand(k))[:, None] + f * (5 + 20 * self._rand(k))[:, None]
            out = (kind == 1) & (self._rand(k) < 0.3)  # (begun out at the peek: the place hidden is back from where it stands)
            r = torch.stack([-f[:, 2], torch.zeros(k, device=self.dev), f[:, 0]], -1)
            self.cov_o[idx] = o - r * (out.float() * (self.cov_edge[idx] + side * self._post_out(idx)))[:, None]
            self.want[idx] = self.armed[idx] & (out | (self._rand(k) < 0.3)); self.twant[idx] = (90 + 270 * self._rand(k)).long(); self.cov_since[idx] = 100

    # ---- scenarios (stage 42, scen): see the stage
    _SC = (  # (to: patrol, run, hide, peek, open, reach, stand; rows by the phase left)
        ((0, .4, 0, 0, 0, .3, .3), (.5, 0, 0, 0, 0, .15, .35), (1, 0, 0, 0, 0, 0, 0), (1, 0, 0, 0, 0, 0, 0), (1, 0, 0, 0, 0, 0, 0), (.5, .3, 0, 0, 0, 0, .2), (.4, .3, 0, 0, 0, .3, 0)),            # the unarmed
        ((0, .45, 0, 0, .3, .1, .15), (.2, 0, 0, 0, .5, .15, .15), (1, 0, 0, 0, 0, 0, 0), (1, 0, 0, 0, 0, 0, 0), (.15, .3, 0, 0, 0, .35, .2), (.25, .35, 0, 0, .4, 0, 0), (.25, .35, .2, 0, .2, 0, 0)),  # the armed, in the open
        ((1, 0, 0, 0, 0, 0, 0), (1, 0, 0, 0, 0, 0, 0), (0, .1, 0, .65, 0, .25, 0), (0, .2, .8, 0, 0, 0, 0), (1, 0, 0, 0, 0, 0, 0), (0, .2, .5, .3, 0, 0, 0), (1, 0, 0, 0, 0, 0, 0)))                    # the armed, at a cover

    def _scen_reset(self, idx):
        k = idx.numel(); on = (self.kind[idx] == 0) & (self._rand(k) < self.st['scen'])
        self.sc_on[idx] = on; self.sc_ph[idx] = 6; self.sc_prev[idx] = 6; self.sc_t[idx] = (30 * self._rand(k)).long(); self.sc_since[idx] = 10 ** 6
        self.sc_ck[idx] = 0; self.sc_seq[idx] = 0; self.sc_nseq[idx] = 0; self.sc_auto[idx] = False; self.sc_tw[idx] = 0; self.sc_mr[idx] = False; self.sc_mrt[idx] = 10 ** 6
        self.cov_kind[idx] = torch.where(on, torch.zeros_like(self.cov_kind[idx]), self.cov_kind[idx]); self.want[idx] = self.want[idx] & ~on
        self.cmd[idx] = torch.where(on[:, None], torch.zeros_like(self.cmd[idx]), self.cmd[idx]); self.still[idx] = torch.where(on, torch.ones_like(self.still[idx]), self.still[idx])
        self.depth[idx] = torch.where(on, torch.zeros_like(self.depth[idx]), self.depth[idx]); self.lean[idx] = torch.where(on, torch.zeros_like(self.lean[idx]), self.lean[idx])
        self.tpick[idx] = torch.where(on, torch.full_like(self.tpick[idx], 10 ** 9), self.tpick[idx])

    def _scen_cover(self, m, o, f):
        """A cover planned for these walkers (as _cover_new's post has them): the place to stand hidden o, the threat along f. Not seen until cov_kind is set (the arrival)."""
        n = self.n; r = self._rand(n, 8); side = torch.where(r[:, 0] < 0.5, -1.0, 1.0); m3 = m[:, None]
        self.sc_ck = torch.where(m, torch.where(r[:, 1] < 0.5, 1, 2), self.sc_ck)
        self.cov_side = torch.where(m, side, self.cov_side); self.cov_edge = torch.where(m, side * (0.20 + 0.15 * r[:, 2]), self.cov_edge)
        self.cov_d = torch.where(m, torch.where(self.pistol, 0.5 + 0.4 * r[:, 3], 0.9 + 0.4 * r[:, 3]), self.cov_d); self.cov_top = torch.where(m, 1.3 + 0.2 * r[:, 4], self.cov_top)
        self.cov_o = torch.where(m3, o, self.cov_o); self.cov_f = torch.where(m3, f, self.cov_f)
        self.cov_T = torch.where(m3, o + torch.tensor([0.0, 1.0, 0.0], device=self.dev) * (1.0 + 0.6 * r[:, 5])[:, None] + f * (5 + 20 * r[:, 6])[:, None], self.cov_T)
        self.cov_low = torch.where(m, (r[:, 7] < self.st.get('cornerlow', 0.0)).float() * (0.5 + 0.5 * self._rand(n)), self.cov_low)
        self.cov_n = torch.where(m3, (self._rand(n, 2) * 2 - 1) * 0.15, self.cov_n)

    def _scen_ask(self, m):
        """These walkers' next point of a reload: the magazine well, a pouch (a rifle's on the chest, a pistol's on the belt), the well."""
        n = self.n; r3 = self._rand(n, 3); well = self.sc_seq != 1
        offw = torch.where(self.pistol[:, None], torch.tensor(PMAG, device=self.dev).expand(n, 3), self.g_mag) + 0.01 * (r3 * 2 - 1)
        offc = torch.stack([-0.1 + 0.2 * r3[:, 0], 0.15 * r3[:, 1], torch.full((n,), -0.18, device=self.dev)], -1); offb = torch.stack([torch.full((n,), -0.2, device=self.dev), -0.05 + 0.1 * r3[:, 1], -0.05 + 0.1 * r3[:, 2]], -1)
        anchor = torch.where(well, 2, torch.where(self.pistol, 0, 1)); off = torch.where(well[:, None], offw, torch.where(self.pistol[:, None], offb, offc)); hand = torch.full((n,), -1.0, device=self.dev)
        un = m & ~self.armed
        if bool(un.any()):  # (the unarmed: a point round the body, either hand, as _picks draws them)
            r4 = self._rand(n, 5); hu = torch.where(r4[:, 0] < 0.5, -1.0, 1.0); au = (r4[:, 1] < 0.5).long()
            a_ = (r4[:, 2] * torch.where(au > 0, 130.0, 200.0) - 30.0) * (math.pi / 180) * hu; rr = 0.16 + 0.08 * r4[:, 3]; y = torch.where(au > 0, -0.05 + 0.3 * r4[:, 4], -0.22 + 0.34 * r4[:, 4])
            hand = torch.where(un, hu, hand); anchor = torch.where(un, au, anchor); off = torch.where(un[:, None], torch.stack([rr * a_.sin(), y, -rr * a_.cos()], -1), off)
        self.ask_reach(m, hand, anchor, off)

    def _room(self, yq, pos):
        """Where each walker faces on the ground (a unit vector), and how far its box goes on that way, m."""
        hd = qrot(yq, self.enz.expand(self.n, 3)) * torch.tensor([1.0, 0.0, 1.0], device=self.dev); hd = hd / hd.norm(dim=-1, keepdim=True).clamp_min(1e-6)
        x = pos[:, 0] - self.T.origin[self.tile, 0]; z = pos[:, 2] - self.zstart
        far = lambda p, h, lo, hi: torch.where(h > 0, hi - p, p - lo).clamp_min(0) / h.abs().clamp_min(1e-4)
        return hd, torch.minimum(far(x, hd[:, 0], -3.2, 3.2), far(z, hd[:, 2], -10.5, 1.5))

    def _scenario(self):
        n, dv = self.n, self.dev; m = self.sc_on
        if not bool(m.any()): return
        if not hasattr(self, '_sc_table'): self._sc_table = torch.tensor(self._SC, device=dv).cumsum(-1)
        big = 10 ** 6; hz = torch.tensor([1.0, 0.0, 1.0], device=dv); zf = torch.zeros(n, device=dv)
        self.tcmd = torch.where(m, big, self.tcmd); self.taim = torch.where(m, big, self.taim); self.twant = torch.where(m, big, self.twant); self.tready = torch.where(m, big, self.tready)
        ph = self.sc_ph; arm = self.armed
        asked = m & (ph == 5) & self.sc_auto & (self.sc_seq == 0) & self.pick  # (its own request, drawn by _picks, has come)
        self.sc_seq = torch.where(asked, 1, self.sc_seq)
        wait = m & (ph == 5) & self.sc_auto & (self.sc_seq == 0)
        self.tpick = torch.where(m & ~self.pick & ~wait, 10 ** 9, self.tpick)
        self.sc_t -= 1; self.sc_since += 1; self.sc_mrt -= 1
        nx = m & (ph == 5) & ~self.sc_auto & ~self.pick & (self.sc_seq + 1 < self.sc_nseq) & (self.sc_t > 0)  # (the next point of a reload, at once)
        if bool(nx.any()):
            self.sc_seq = self.sc_seq + nx.long(); self.draw_n -= int((nx & self.draw).sum()); self._scen_ask(nx); self.draw_back = self.draw_back & ~nx
        pos = self.qpos[:, 0:3]; to = (self.sc_goal - pos) * hz; left = to.norm(dim=-1)
        yaw, yq = self._heading()
        ox = self.T.origin[self.tile, 0]; prog = self.zstart - pos[:, 2]
        outside = ((pos[:, 0] - ox).abs() > 4.0) | (prog < -3.0) | (prog > 12.0)
        free = ~self.pick & ~self.hand_off & ~self.draw
        end = torch.where(ph == 1, (left < 0.3) | (self.sc_t <= 0), torch.where(ph == 5, free & ((self.sc_seq >= self.sc_nseq - 1) | (self.sc_t <= 0)), self.sc_t <= 0))
        end = m & (end | ((ph == 0) & (left < 0.4)) | ((ph == 4) & outside))
        force = (m & (ph <= 1) & (self.sc_mrt <= 0) & (left > 1.5) & free & ~end & ~outside & ((ph == 0) | (self.sc_ck == 0))) if self.st.get('sc2') else torch.zeros_like(end)  # (a reach on the way)
        end = end | force
        if bool(end.any()):
            ctx = torch.where(arm, torch.where(self.cov_kind > 0, 2, 1), 0)
            new = (self._rand(n)[:, None] > self._sc_table[ctx, ph]).sum(-1).clamp(max=6)
            new = torch.where(force, torch.full_like(new, 5), new); self.sc_mrt = torch.where(end, big, self.sc_mrt)
            new = torch.where(outside, torch.zeros_like(new), new)
            new = torch.where((ph == 1) & (self.sc_ck > 0) & (left < 0.3), torch.full_like(new, 2), new)
            r = self._rand(n, 6); ent = lambda p_: end & (new == p_)
            self.sc_prev = torch.where(end, ph, self.sc_prev); self.sc_ph = torch.where(end, new, ph); self.sc_since = torch.where(end, 0, self.sc_since); self.sc_mr = self.sc_mr & ~end
            lv = end & (self.cov_kind > 0) & (new != 2) & (new != 3) & (new != 5)  # (away from the cover)
            self.cov_kind = torch.where(lv, 0, self.cov_kind)
            gnd = self._ground(pos[:, 0:1], pos[:, 2:3])[:, 0]
            e = ent(0)  # patrol: a walk to a point of its box
            g = torch.stack([ox + (2 * r[:, 0] - 1) * 2.5, gnd, self.zstart - 9.0 * r[:, 1]], -1)
            self.sc_goal = torch.where(e[:, None], g, self.sc_goal); self.sc_v = torch.where(e, 0.6 + 0.7 * r[:, 2], self.sc_v); self.sc_t = torch.where(e, (180 + 300 * r[:, 3]).long(), self.sc_t)
            if self.st.get('sc2'):
                e01 = (ent(0) | ent(1)) & (self._rand(n) < self.st['blend']); self.sc_mrt = torch.where(e01, (20 + 130 * self._rand(n)).long(), self.sc_mrt)
            e = ent(1)  # a run, 4 m or more along the box; the armed's to a cover, 6 in 10
            gp = torch.where(prog < 4.5, prog + 4.0 + r[:, 1] * (5.0 - prog).clamp_min(0), prog - 4.0 - r[:, 1] * (prog - 4.0).clamp_min(0))
            g = torch.stack([ox + (2 * r[:, 0] - 1) * 2.0, gnd, self.zstart - gp], -1)
            if self.st.get('runahead'):
                hd, rm = self._room(yq, pos); da = 4.0 + r[:, 1] * (rm.clamp(max=9.0) - 4.0).clamp_min(0)
                ga = pos + hd * da[:, None]; ga[:, 1] = gnd; g = torch.where((rm >= 4.0)[:, None], ga, g); self.sc_al = self.sc_al & ~e
            self.sc_goal = torch.where(e[:, None], g, self.sc_goal); self.sc_v = torch.where(e, 2.0 + r[:, 2], self.sc_v); self.sc_t = torch.where(e, 600, self.sc_t); self.sc_ck = torch.where(e, 0, self.sc_ck)
            cv = e & arm & (r[:, 3] < 0.6)
            if bool(cv.any()):
                f = (g - pos) * hz; self._scen_cover(cv, g, f / f.norm(dim=-1, keepdim=True).clamp_min(1e-6))
            e = ent(2)  # hidden behind the cover (one put where it stands, the threat ahead, if it has none)
            here = e & (self.cov_kind == 0) & (ph != 1)
            if bool(here.any()):
                o = pos.clone(); o[:, 1] = gnd; self._scen_cover(here, o, qrot(yq, self.enz.expand(n, 3)) * hz)
            self.cov_since = torch.where(e, torch.where(ph == 3, 0, 100), self.cov_since); self.cov_kind = torch.where(e, self.sc_ck, self.cov_kind); self.cov_set = self.cov_set | e
            self.want = self.want & ~e; self.ready = self.ready | e; self.sc_t = torch.where(e, (60 + 120 * r[:, 4]).long(), self.sc_t)
            e = ent(3)  # out to shoot
            self.want = self.want | e; self.ready = self.ready | e; self.cov_since = torch.where(e, 0, self.cov_since); self.sc_t = torch.where(e, (90 + 270 * r[:, 4]).long(), self.sc_t)
            e4 = ent(4)  # a threat in the open: standing (4 in 10) or moving any way, 3 in 10 crouched
            ya = (2 * r[:, 0] - 1) * 1.0; pa = (2 * r[:, 1] - 1) * 0.3
            self.aimw = torch.where(e4[:, None], qrot(yq, torch.stack([ya.sin() * pa.cos(), pa.sin(), -ya.cos() * pa.cos()], -1)), self.aimw)
            st_ = r[:, 2] < 0.4; c = torch.stack([-0.5 + 1.7 * r[:, 3], (2 * r[:, 4] - 1) * 0.5, zf], -1) * (~st_)[:, None].float()
            self.cmd = torch.where(e4[:, None], c, self.cmd); self.still = torch.where(e4, st_.float(), self.still); self.lean = torch.where(e4, zf, self.lean)
            self.depth = torch.where(e4, torch.where(r[:, 5] < 0.3, self._rand(n), zf), self.depth); self.ready = self.ready | e4; self.sc_tw = torch.where(e4, 0, self.sc_tw); self.sc_t = torch.where(e4, (120 + 240 * r[:, 5]).long(), self.sc_t)
            sh = e | e4  # (a new target: how close a shot must be, drawn again)
            drawn = torch.exp(math.log(TOL[0]) + (math.log(TOL[1]) - math.log(TOL[0])) * self._rand(n))
            self.tol = torch.where(sh, drawn if self.hold_tol else (drawn * (1 + (TOL_EASY - 1) * (1 - self.tlevel))).clamp(max=TOL_MAX), self.tol); self.hit_aim = self.hit_aim & ~sh; self.asked = torch.where(sh, 0, self.asked)
            e = ent(5)  # a reach: the armed's reload half the time, else one request of _picks' own
            opn = e & (self.cov_kind == 0); mr = torch.zeros_like(e)
            if self.st.get('blend'):  # (made on the move: as it was going, the hand to its own body or gun)
                mr = opn & (self._rand(n) < self.st['blend']) & ((ph <= 1) | ((ph == 4) & (self.still < 0.5)))
                if self.st.get('sc2'): mr = opn & (force | ((self._rand(n) < self.st['blend']) & (ph == 4) & (self.still < 0.5))); self.sc_dep = torch.where(mr, self.depth, self.sc_dep)
                opn = opn & ~mr
                self.sc_mr = self.sc_mr | mr; self.sc_cmd = torch.where(mr[:, None], self.cmd, self.sc_cmd)
            self.cmd = torch.where(opn[:, None], torch.zeros_like(self.cmd), self.cmd); self.still = torch.where(opn, 1.0, self.still); self.lean = torch.where(opn, zf, self.lean); self.depth = torch.where(opn, zf, self.depth)
            self.want = self.want & ~e; au = (~arm | (r[:, 0] < 0.5)) & ~mr
            self.sc_auto = torch.where(e, au, self.sc_auto); self.sc_seq = torch.where(e, 0, self.sc_seq); self.sc_nseq = torch.where(e, torch.where(au, 2, torch.where(arm, 3, 1)), self.sc_nseq); self.sc_t = torch.where(e, 600, self.sc_t)
            self.tpick = torch.where(e & au, 0, self.tpick); self.pick_grace = torch.where(e & au, 0, self.pick_grace)
            if bool((e & ~au).any()): self._scen_ask(e & ~au)
            e = ent(6)  # stand
            self.cmd = torch.where(e[:, None], torch.zeros_like(self.cmd), self.cmd); self.still = torch.where(e, 1.0, self.still); self.lean = torch.where(e, zf, self.lean); self.depth = torch.where(e, zf, self.depth)
            self.want = self.want & ~e; self.ready = torch.where(e, r[:, 0] < 0.5, self.ready); self.sc_t = torch.where(e, (30 + 90 * r[:, 1]).long(), self.sc_t)
            if self.st.get('sc2'):  # (an aim ahead of it: the last one drawn may be behind)
                ya6 = (2 * r[:, 2] - 1) * 0.6; self.aimw = torch.where(e[:, None], qrot(yq, torch.stack([ya6.sin(), zf, -ya6.cos()], -1)), self.aimw)
            ph = self.sc_ph; to = (self.sc_goal - pos) * hz; left = to.norm(dim=-1)
        if self.st.get('sc2'):  # (a mover from the open out of its box: walked to the box's middle, as a patrol)
            cvt = m & (ph == 5) & self.sc_mr & (self.sc_prev > 1) & outside
            if bool(cvt.any()):
                self.sc_prev = torch.where(cvt, 0, self.sc_prev); self.sc_v = torch.where(cvt, 1.0, self.sc_v)
                self.sc_goal = torch.where(cvt[:, None], torch.stack([ox, pos[:, 1], self.zstart - 4.5], -1), self.sc_goal); to = (self.sc_goal - pos) * hz; left = to.norm(dim=-1)
        mrn = m & (ph == 5) & self.sc_mr; mrs = mrn & (self.sc_prev <= 1); runlike = (ph == 1) | (mrs & (self.sc_prev == 1))
        if bool(mrn.any()):  # (a reach on the move: no stand, no cost for leaving where it was asked; at its point, another of the box)
            self.pick_x0 = torch.where(mrn[:, None], self.qpos[:, [0, 2]], self.pick_x0); self.pick_wait = self.pick_wait & ~mrn
            mo = mrn & ~mrs; self.cmd = torch.where(mo[:, None], self.sc_cmd, self.cmd); self.still = torch.where(mo, zf, self.still)
            if self.st.get('sc2'): self.depth = torch.where(mo, self.sc_dep, self.depth); self.pick_depth = torch.where(mo, self.sc_dep, self.pick_depth)
            rg = mrs & (left < 0.6)
            if bool(rg.any()):
                r2 = self._rand(n, 2); g = torch.stack([ox + (2 * r2[:, 0] - 1) * 2.5, pos[:, 1], self.zstart - 9.0 * r2[:, 1]], -1)
                self.sc_goal = torch.where(rg[:, None], g, self.sc_goal); to = (self.sc_goal - pos) * hz; left = to.norm(dim=-1)
        mv = m & ((ph <= 1) | mrs)  # (to its point, as the game's path follower: a turn rate and a speed)
        v_ = qrot(qconj(yq), to / left.clamp_min(1e-6)[:, None]); err = -torch.atan2(v_[:, 0], -v_[:, 2]); sp = torch.minimum((left * 1.3).clamp_min(0.4), self.sc_v)
        if self.st.get('runahead'):  # (nearly facing its goal: the goal, and a cover planned there, which is not seen before the arrival, put straight ahead)
            hd, rm = self._room(yq, pos); sn = mv & runlike & ~self.sc_al & (err.abs() < 0.3) & (left > 1.5) & (rm > 2.5)
            if bool(sn.any()):
                l2 = torch.minimum(left, rm); g = pos + hd * l2[:, None]; g[:, 1] = self._ground(pos[:, 0:1], pos[:, 2:3])[:, 0]
                self.sc_goal = torch.where(sn[:, None], g, self.sc_goal); left = torch.where(sn, l2, left); err = torch.where(sn, zf, err); self.sc_al = self.sc_al | sn
                cs = (sn & (ph == 1) & (self.sc_ck > 0))[:, None]; dT = self.cov_T - self.cov_o; T2 = g + hd * (dT * hz).norm(dim=-1, keepdim=True); T2[:, 1] = g[:, 1] + dT[:, 1]
                self.cov_T = torch.where(cs, T2, self.cov_T); self.cov_o = torch.where(cs, g, self.cov_o); self.cov_f = torch.where(cs, hd, self.cov_f)
                sp = torch.minimum((left * 1.3).clamp_min(0.4), self.sc_v)
        sp = torch.where(runlike, torch.where(err.abs() > 0.6, sp.clamp(max=0.4 if self.st.get('sc2') else 1.0), sp), torch.where(err.abs() > 1.0, sp.clamp(max=0.3), sp))
        if self.st.get('sc2'):  # (a run is straight: no expert turns at one (told 2.3 m/s and 0.5 rad/s, run9 turns at 0.1-0.15. The falls once given here were the old body's). Turned to its goal at a walk first, run once within 0.08 rad, until 0.25 off)
            self.sc_al = torch.where(err.abs() < 0.08, torch.ones_like(self.sc_al), torch.where(err.abs() > 0.25, torch.zeros_like(self.sc_al), self.sc_al)); sp = torch.where(runlike & ~self.sc_al, sp.clamp(max=1.0), sp)
        if self.st.get('hurt'): sp = torch.where((self.t >= self.hurt_tell) & (self.hurt_leg < 0.6), sp.clamp(max=HURT_V), sp)
        tr = torch.where(sp > 1.8, (2.0 * err).clamp(-0.5, 0.5), (2.0 * err).clamp(-1.0, 1.0))
        if self.st.get('sc2'): tr = torch.where(sp > 1.8, zf, tr)
        if self.st.get('brisk'): tr = torch.where(sp > 1.8, (2.0 * err).clamp(-1.0, 1.0), (2.5 * err).clamp(-2.5, 2.5))
        self.cmd = torch.where(mv[:, None], torch.stack([sp, zf, tr], -1), self.cmd); self.still = torch.where(mv, zf, self.still); self.depth = torch.where(mv, zf, self.depth); self.lean = torch.where(mv, zf, self.lean)
        self.ready = self.ready & ~mv; self.want = self.want & ~mv
        op = m & (ph == 4); self.sc_tw = self.sc_tw - op.long(); fl = op & (self.sc_tw <= 0)  # (in the open: a shot asked and not, 1-3 s)
        self.want = torch.where(fl, self._rand(n) < 0.7, self.want); self.sc_tw = torch.where(fl, (60 + 120 * self._rand(n)).long(), self.sc_tw)
        fast = m & (torch.hypot(self.cmd[:, 0], self.cmd[:, 1]) > 1.8); self.ready = self.ready & ~fast
        self.want = torch.where(m, self.want & self.ready & arm & free, self.want)
        if self.st.get('cover'): self._cover_tell()  # (again: a reach behind a low wall keeps the crouch it was told)

    def _post_out(self, idx=None):
        """How far past a corner's edge the place out is (m): POST out, and 12 cm more for a rifle at a corner open on the left (the rifle is at the right shoulder)."""
        x = POST['out'] + 0.12 * ((self.cov_side < 0) & ~self.pistol).float()
        return x if idx is None else x[idx]

    def _cover_seen(self, p, gap=False):
        """Which of these points [n, K, 3] the threat can see past the cover (gap: how far, m, each is from being seen:
        from the corner's edge or under the wall's top, where its line to the threat crosses the wall; 0 seen)."""
        f, o, T = self.cov_f[:, None], self.cov_o[:, None], self.cov_T[:, None]; r = torch.stack([-self.cov_f[:, 2], torch.zeros_like(self.cov_f[:, 0]), self.cov_f[:, 0]], -1)[:, None]
        w0 = o + f * self.cov_d[:, None, None]
        a = ((T - w0) * f).sum(-1); b = ((p - w0) * f).sum(-1)
        q = T + (p - T) * (a / (a - b).clamp_min(1e-6))[..., None]   # (where the line to the threat crosses the wall's plane)
        sq = ((q - o) * r).sum(-1); hq = q[..., 1] - o[..., 1]
        if self.st.get('post'):  # (what is past the plane: by where it is itself; inside the wall's extent it is through the wall, hidden)
            sq = torch.where(b >= 0, ((p - o) * r).sum(-1), sq); hq = torch.where(b >= 0, p[..., 1] - o[..., 1], hq)
        behind = torch.where((self.cov_kind == 1)[:, None], self.cov_side[:, None] * (sq - self.cov_edge[:, None]) < 0, hq < self.cov_top[:, None])
        seen = ((b >= 0) & (not self.st.get('post'))) | ~behind | (self.cov_kind == 0)[:, None]
        if self.st.get('post') and not gap: self.cov_pen = (b.clamp(0, 0.3) * (behind & (self.cov_kind > 0)[:, None]).float()).max(dim=1).values
        if gap: return torch.where(seen, torch.zeros_like(sq), torch.where((self.cov_kind == 1)[:, None], -self.cov_side[:, None] * (sq - self.cov_edge[:, None]), self.cov_top[:, None] - hq).clamp(0, 0.5))
        return seen

    def _cover(self):
        """What the threat sees of each walker (0-1, of 18 parts by weight), and whether it can shoot: the muzzle and the head clear."""
        n, B = self.n, self.bid
        ids = [B['neck'], B['chest'], B['pelvis'], B['uarmL'], B['uarmR'], B['farmL'], B['farmR'], B['handL'], B['handR'], B['shinL'], B['shinR'], B['footL'], B['footR']]
        pts = self.xpos[:, ids].clone(); pts[:, 0] = pts[:, 0] + 0.19 * qrot(self.xquat[:, B['neck']], self.ey.expand(n, 3))
        gp = torch.where(self.pistol[:, None], self.xpos[:, self.pist], self.xpos[:, self.gun]) + qrot(self._gunq(), self.enz.expand(n, 3)) * torch.where(self.pistol, 0.12, 0.45)[:, None]
        see = self._cover_seen(torch.cat([pts, gp[:, None]], 1)).float()
        wgt = torch.tensor([3.0, 3.0, 2.0] + [1.0] * 10, device=self.dev)
        self.cov_gap = self._cover_seen(torch.stack([pts[:, 0], gp], 1), gap=True).max(dim=1).values
        self.cov_x = (see[:, 1:13] * wgt[1:]).sum(-1) / wgt.sum()
        return (see[:, :13] * wgt).sum(-1) / wgt.sum(), (see[:, 13] > 0) & (see[:, 0] > 0)

    def _cover_tell(self):
        """The lean and crouch the game gives behind cover: a place to start from."""
        has = (self.cov_kind > 0) & self.armed; corner = has & (self.cov_kind == 1); low = has & (self.cov_kind == 2); w = self.want
        self.lean = torch.where(corner, torch.where(w, self.cov_side * (0.75 + self.cov_n[:, 0] * 1.5).clamp(0.3, 1.0), torch.zeros_like(self.lean)), torch.where(low, torch.zeros_like(self.lean), self.lean))
        pel = torch.where(w, self.cov_top - 0.40, self.cov_top - 0.75) + self.cov_n[:, 1]
        self.depth = torch.where(low, ((H_WALK - pel) / H_DEEP).clamp(0, 1), self.depth)
        if self.st.get('post'):
            self.lean = torch.where(corner & w, self.cov_side * (0.9 + self.cov_n[:, 0]).clamp(0.75, 1.0), self.lean)
            self.depth = torch.where(corner, torch.where(w, (POST['squat'] + self.cov_n[:, 1] * 0.5).clamp(0.24, 0.40), torch.zeros_like(self.depth)), self.depth)
            self.depth = torch.where(corner & (self.cov_low > 0), self.cov_low, self.depth)  # (the place to stand, as the walk's commands; the aim on the threat)
            f = self.cov_f; r = torch.stack([-f[:, 2], torch.zeros(self.n, device=self.dev), f[:, 0]], -1)
            pt = self.cov_o + r * ((w & corner).float() * (self.cov_edge + self.cov_side * self._post_out()))[:, None]
            yaw, yq = self._heading(); e = qrot(qconj(yq), (pt - self.qpos[:, 0:3]) * torch.tensor([1.0, 0.0, 1.0], device=self.dev))
            h = qrot(yq, self.enz.expand(self.n, 3)); ye = torch.atan2(h[:, 2] * f[:, 0] - h[:, 0] * f[:, 2], (h * f).sum(-1))
            near = e.norm(dim=-1) < 0.05
            c = torch.stack([torch.where(near, torch.zeros_like(ye), (-2.0 * e[:, 2]).clamp(-0.4, 0.4)), torch.where(near, torch.zeros_like(ye), (2.0 * e[:, 0]).clamp(-0.6, 0.6)), (2.0 * ye).clamp(-1.0, 1.0)], -1)
            self.cmd = torch.where(has[:, None], c, self.cmd); self.still = torch.where(has, near.float(), self.still)
            self.tcmd = torch.where(has, self.tcmd.clamp_min(100), self.tcmd); self.taim = torch.where(has, self.taim.clamp_min(100), self.taim)
            d = self.cov_T - (self.qpos[:, 0:3] + torch.tensor([0.0, 0.5, 0.0], device=self.dev)); self.aimw = torch.where(has[:, None], d / d.norm(dim=-1, keepdim=True).clamp_min(1e-6), self.aimw)

    def _shoulder_err(self):
        """How far (m) two points of the gun are from where the game's animations hold them, in the chest's frame: the
        rifle's stock and forend; for a pistol carrier the pistol's grip and muzzle."""
        n, c = self.n, self.bid['chest']
        iq = qconj(self.xquat[:, c])
        out = []
        for (rg, rc), (pg, pc) in ((STOCK, PGRIP), (FOREND, PMUZZLE)):
            f3 = lambda v: torch.tensor(v, device=self.dev)
            pr = self.xpos[:, self.gun] + qrot(self.xquat[:, self.gun], torch.stack([torch.full_like(self.g_butt, rg[0]), torch.full_like(self.g_butt, rg[1]), rg[2] + self.g_butt - STOCK[0][2]], -1))  # (the butt where this rifle has it)
            pp = self.xpos[:, self.pist] + qrot(self.xquat[:, self.pist], f3(pg).expand(n, 3))
            dr, dp = qrot(iq, pr - self.xpos[:, c]) - f3(rc), qrot(iq, pp - self.xpos[:, c]) - f3(pc)
            if self.st.get('upright'):  # (carried lowered: the butt may come down)
                lo_ = (~self.ready).float()[:, None] * self.ey
                dr = dr - lo_ * dr[:, 1:2].clamp(-DROP['rifle'], 0); dp = dp - lo_ * dp[:, 1:2].clamp(-DROP['pistol'], 0)
            if self.st.get('sights'):  # (the gun may come up to the eye)
                ex = torch.tensor([1.0, 0.0, 0.0], device=self.dev)
                dr = dr - self.ey * dr[:, 1:2].clamp(0, RAISE['rifle']) - ex * dr[:, 0:1].clamp(-INWARD, 0); dp = dp - self.ey * dp[:, 1:2].clamp(0, RAISE['pistol']) - ex * dp[:, 0:1].clamp(-INWARD, 0)
            er, ep = dr.norm(dim=-1), dp.norm(dim=-1)
            out.append(torch.where(self.pistol, ep, er))
        return out

    def _sight_err(self):
        """How far (m) the right eye is from the held gun's sight line (off it, or outside its stretch behind the
        grip), and the angle (rad) between where the head faces and the bore."""
        n, nk = self.n, self.bid['neck']
        f3 = lambda v: torch.tensor(v, device=self.dev).expand(n, 3)
        eye = self.xpos[:, nk] + qrot(self.xquat[:, nk], f3(EYE))
        gq = self._gunq(); gp = torch.where(self.pistol[:, None], self.xpos[:, self.pist], self.xpos[:, self.gun])
        e = qrot(qconj(gq), eye - gp)
        sg = lambda k: torch.where(self.pistol, SIGHT['pistol'][k], SIGHT['rifle'][k])
        sh = torch.where(self.pistol, torch.zeros_like(self.g_butt), self.g_butt - STOCK[0][2])  # (a longer stock: the eye that much further behind the origin)
        along = (sg(1) + sh - e[:, 2]).clamp_min(0) + (e[:, 2] - sg(2) - sh).clamp_min(0)
        err = torch.sqrt(e[:, 0] ** 2 + (e[:, 1] - sg(0) - self.g_sh) ** 2 + along ** 2)
        gaze = torch.acos((qrot(self.xquat[:, nk], self.enz.expand(n, 3)) * qrot(gq, self.enz.expand(n, 3))).sum(-1).clamp(-1, 1))
        return err, gaze

    def _gunq(self):
        return torch.where(self.pistol[:, None], self.xquat[:, self.pist], self.xquat[:, self.gun])

    def _aim_h(self, aim=None):
        """The aim in the heading frame (unit; zero for the unarmed)."""
        _, yq = self._heading()
        return qrot(qconj(yq), self.aimw if aim is None else aim) * self.armed[:, None].float()

    def _aim_eff(self):
        """The direction the gun is to point (the world's frame): the aim, or carried (not ready) 45 degrees down ahead."""
        low = qrot(self._heading()[1], torch.tensor([0.0, -0.7071, -0.7071], device=self.dev).expand(self.n, 3))
        return torch.where(self.ready[:, None], self.aimw, low)

    def _aim_seen(self):
        """The aim's direction as the walker is told it (the world's frame): from stage 10 off the true one by the
        drifting error, less the nearer the eye is to the sight line. Sets self.sigma (rad; 0 before stage 10)."""
        if not self.st.get('sights'):
            self.sigma.zero_(); return self.aimw
        e, _ = self._sight_err()
        self.sigma = (BLUR[0] + (BLUR[1] - BLUR[0]) * (1 - torch.exp(-(e / BLUR_D) ** 2))) * self.armed.float()
        a = self._aim_eff()
        u = torch.linalg.cross(a, self.ey.expand_as(a)); u = u / u.norm(dim=-1, keepdim=True).clamp_min(1e-6); v = torch.linalg.cross(a, u)
        s = a + (self.sigma * self.blur[:, 0])[:, None] * u + (self.sigma * self.blur[:, 1])[:, None] * v
        return s / s.norm(dim=-1, keepdim=True).clamp_min(1e-6)

    def _reset(self, idx):
        if idx.numel() == 0: return
        k, dv = idx.numel(), self.dev
        q = self.qpos0.expand(k, -1).clone()
        if self.terrain:  # (at the head of its tile, facing across it)
            tile = self.kind[idx] * LEVELS + self.level[idx]
            o = self.T.origin[tile]
            q[:, 0] += o[:, 0]; q[:, 2] += o[:, 1] + START; q[:, 1] += self.T.y0[tile]
            self._commands(idx)
            yaw = (self._rand(k) * 2 - 1) * 0.3 + self._facing(idx)
        else:
            yaw = (self._rand(k) * 2 - 1) * math.pi
        self.zstart[idx] = q[:, 2]
        q[:, 3:7] = yaw_quat(yaw)
        # (a little off the neutral pose: the hinges a few degrees, the balls a small turn)
        for i in self.Ho:
            j = self.J[i]
            if not j.get('passive'): q[:, j['qa']] = ((self._rand(k) * 2 - 1) * 0.05).clamp(self.ho_lo[self.Ho.index(i)], self.ho_hi[self.Ho.index(i)])
        for i in self.Bo:
            qa = self.J[i]['qa']
            q[:, qa:qa + 4] = from_rotvec((self._rand(k, 3) * 2 - 1) * 0.05)
        self.settle[idx] = 0; self.upt[idx] = -1.0
        if self.st.get('getup'):  # (dropped: any way up, the joints anywhere within 0.7 rad of straight, limp until it has come to rest)
            dn = self._rand(k) >= 0.1
            rq = torch.randn(k, 4, device=dv, generator=self.gen); rq = rq / rq.norm(dim=-1, keepdim=True)
            q[:, 3:7] = torch.where(dn[:, None], rq, q[:, 3:7]); q[:, 1] = torch.where(dn, 1.05 + 0.2 * self._rand(k), q[:, 1])  # (high enough that no limb starts in the floor: from 0.5 m some were thrown metres up)
            for i in self.Ho:
                j = self.J[i]
                if not j.get('passive'): q[:, j['qa']] = torch.where(dn, ((self._rand(k) * 2 - 1) * 0.7).clamp(self.ho_lo[self.Ho.index(i)], self.ho_hi[self.Ho.index(i)]), q[:, j['qa']])
            for i in self.Bo:
                qa = self.J[i]['qa']
                q[:, qa:qa + 4] = torch.where(dn[:, None], from_rotvec((self._rand(k, 3) * 2 - 1) * 0.5), q[:, qa:qa + 4])
            self.settle[idx] = torch.where(dn, (80 + 30 * self._rand(k)).long(), torch.zeros(k, dtype=torch.long, device=dv))
            # (three in ten: on its feet, tipped up to 45 degrees, limp 0.3-0.6 s: caught part way down. getup1, every drop
            # left to come to rest, had not one more standing after 18 minutes)
            part = dn & (self._rand(k) < 0.33)
            ax = self._rand(k) * 2 * math.pi; tip = from_rotvec(torch.stack([ax.cos(), torch.zeros_like(ax), ax.sin()], -1) * (self._rand(k) * 0.8)[:, None])
            q[:, 3:7] = torch.where(part[:, None], qmul(tip, yaw_quat((self._rand(k) * 2 - 1) * math.pi)), q[:, 3:7])
            q[:, 1] = torch.where(part, self.qpos0[1] + 0.03, q[:, 1])
            self.settle[idx] = torch.where(part, (18 + 18 * self._rand(k)).long(), self.settle[idx])
            if not self.hold:  # (the legs and the trunk at 55-100% of their strength, the arms whole: getup3 stood on its legs alone, the hips at their most torque half the time, and at 70% strength 18% stood)
                # (from getup10: each part a strength of its own, 50-100% (the trunk, each leg, each arm), and one walker in four
                # a damaged limb, one of the four at 25-50%. At 50% in every joint getup9 stood 7% of the time)
                lo = self.st.get('weak', 0.55); G5 = ('trunk', 'legL', 'legR', 'armL', 'armR')
                ws = lo + (1 - lo) * self._rand(k, 5)
                hurt = (self._rand(k) < (0.4 if self.st.get('dead') else 0.25))[:, None] & (torch.arange(5, device=dv)[None] == 1 + (self._rand(k) * 4).long().clamp(max=3)[:, None])
                ws = torch.where(hurt, 0.25 + 0.25 * self._rand(k, 5), ws)
                if self.st.get('dead'): ws = torch.where(hurt & (self._rand(k) < 0.5)[:, None], torch.zeros_like(ws), ws)  # (half of the hurt limbs dead: no strength at all)
                wh = torch.ones(k, len(self.jn_h), device=dv); wb = torch.ones(k, len(self.jn_b), device=dv)
                for c, g in enumerate(G5):
                    wh = torch.where(self.m_part[g][0] > 0, ws[:, c:c + 1], wh); wb = torch.where(self.m_part[g][1] > 0, ws[:, c:c + 1], wb)
                self.weak_h[idx] = wh; self.weak_b[idx] = wb
                if self.st.get('tired'): self.tired[idx] = torch.where(self._rand(k) < 0.4, torch.zeros(k, device=dv), self._rand(k))  # (four in ten fresh, the rest anywhere up to worn out)
        self.qpos[idx] = q
        self.qvel[idx] = (self._rand(k, self.mjm.nv) * 2 - 1) * 0.05
        self.filt[idx] = 0; self.last[idx] = 0; self.prev_act[idx] = 0
        self.t[idx] = 0; self.phase[idx] = self._rand(k)
        if self.st.get('hurt') and not self.st.get('getup') and not self.hold:  # (the hit this episode: which part, how weak, when, when told)
            hit = self._rand(k) < self.st['hurt']; part = (self._rand(k) * 5).long().clamp(max=4); sg = torch.where(part == 0, 0.5 + 0.4 * self._rand(k), 0.3 + 0.5 * self._rand(k))
            ph = torch.ones(k, len(self.jn_h), device=dv); pb = torch.ones(k, len(self.jn_b), device=dv)
            for c, g in enumerate(('trunk', 'legL', 'legR', 'armL', 'armR')):
                on = (hit & (part == c))[:, None]; ph = torch.where(on & (self.m_part[g][0] > 0), sg[:, None], ph); pb = torch.where(on & (self.m_part[g][1] > 0), sg[:, None], pb)
            self.hurt_h[idx] = ph; self.hurt_b[idx] = pb; self.hurt_leg[idx] = torch.where(hit & ((part == 1) | (part == 2)), sg, torch.ones_like(sg))
            at = torch.where(hit, torch.where(self._rand(k) < 0.3, torch.zeros(k, device=dv), 840 * self._rand(k)).long(), torch.full((k,), 10 ** 9, dtype=torch.long, device=dv))
            self.hurt_at[idx] = at; self.hurt_tell[idx] = at + (30 * self._rand(k)).long()
        if self.st.get('guns') and not self.hold:  # (this episode's rifle)
            rg_ = lambda q: GUNS[q][0] + (GUNS[q][1] - GUNS[q][0]) * self._rand(k)
            self.g_butt[idx] = rg_('butt'); self.g_sup[idx] = rg_('sup'); self.g_supy[idx] = rg_('supy')
            self.g_mag[idx] = torch.stack([torch.zeros(k, device=dv), rg_('magy'), -rg_('magz')], -1)
            self.g_psup[idx] = torch.stack([torch.full((k,), PSUP[0], device=dv), rg_('psupy'), -rg_('psupz')], -1)
            self.g_grip[idx] = torch.stack([rg_('gripf'), rg_('gripd')], -1); self.g_sh[idx] = torch.where(self.pistol[idx], rg_('psight'), rg_('sight'))
            self._gunfit(idx)
        if not self.terrain: self._commands(idx)
        nb = self.mjm.nbody
        if self.st['dr']:  # (domain randomization from stage 2, §6: the motors' gains and limits, each link's mass, the feet's friction, a decision's delay)
            self.kps[idx] = 0.8 + 0.4 * self._rand(k); self.fs[idx] = 0.85 + 0.3 * self._rand(k)
            ms = 0.9 + 0.2 * self._rand(k, nb)
            self.fric[idx] = 0.5 + 0.7 * self._rand(k); self.lat[idx] = self._rand(k) < 0.5
        else:
            self.kps[idx] = 1; self.fs[idx] = 1
            ms = torch.ones(k, nb, device=dv); self.fric[idx] = self.gfric0[0, 0]; self.lat[idx] = False
        self.bmass[idx] = self.bmass0 * ms; self.binert[idx] = self.binert0 * ms[..., None]; self.mscale[idx] = ms[:, 1:].mean(-1)
        # the gun: of the armed, 60% the rifle (2.5-5 kg) in both hands, 40% a pistol (0.7-1.5 kg) in the right hand
        # alone; nothing for the unarmed (and their hands apart)
        arm = self._rand(k) < self.st.get('armed', 0.0)
        pis = arm & (self._rand(k) < 0.4); rif = arm & ~pis
        kr = torch.where(rif, 2.5 + 2.5 * self._rand(k), torch.zeros(k, device=dv)); kpi = torch.where(pis, 0.7 + 0.8 * self._rand(k), torch.zeros(k, device=dv))
        self.armed[idx] = arm; self.pistol[idx] = pis; self.gunkg[idx] = kr + kpi
        bm = self.bmass[idx]; bm[:, self.gun] = kr; bm[:, self.pist] = kpi; self.bmass[idx] = bm
        bi = self.binert[idx]; bi[:, self.gun] = self.binert0[self.gun] * (kr / self.gun_kg0)[:, None]; bi[:, self.pist] = self.binert0[self.pist] * (kpi / self.pist_kg0)[:, None]; self.binert[idx] = bi
        two = bool(self.st.get('shoot'))  # (the pistol in both hands)
        e = self.eq[idx]; e[:, 0] = rif.to(e.dtype); e[:, 1] = (pis & two).to(e.dtype); self.eq[idx] = e
        lo = torch.where(pis, math.log(RECOIL['pistol'][0]), math.log(RECOIL['rifle'][0])); hi = torch.where(pis, math.log(RECOIL['pistol'][1]), math.log(RECOIL['rifle'][1]))
        self.recoil[idx] = torch.where(arm, torch.exp(lo + (hi - lo) * self._rand(k)), torch.zeros(k, device=dv)) * float(two)
        self.cool[idx] = 0; self.since_shot[idx] = 10 ** 6; self.r_gun[idx] = 0; self.want[idx] = False; self.hit_aim[idx] = False; self.asked[idx] = 0
        if self.st.get('shoulder'):  # (most rifle carriers start with it shouldered)
            qn = self.qpos[idx]
            for sel, hold in ((rif, SHOULDERED), (pis & two, PISTOL_HOLD)):
                up = sel & (self._rand(k) < 0.7)
                if up.any():
                    for nm, v in hold.items():
                        qa = self.J[next(i for i, j in enumerate(self.J) if j['name'] == nm)]['qa']
                        qn[up, qa:qa + len(v)] = torch.tensor(v, device=dv)
            self.qpos[idx] = qn
        self.pmark[idx] = 0; self.dmark[idx] = 0
        fr = self.gfric0.expand(k, -1, -1).clone(); fr[:, self.fric_g, 0] = self.fric[idx][:, None]; self.gfric[idx] = fr
        self.lag[idx] = 0
        self.push_left[idx] = 0; self.since_push[idx] = 10 ** 6; self.had_push[idx] = False; self._next_push(idx)
        self.fresh[idx] = True
        for kk in self.MS: self.ms[kk][idx] = 0
        self.cov_set[idx] = False
        self._aims(idx)
        self.td_t[idx] = 600.0; self.down_prev[idx] = 1.0; self.fly_ema[idx] = 0.0
        self.hand_off[idx] = False; self.pick[idx] = False; self.pick_body[idx] = False; self.draw_back[idx] = False; self.draw_prog[idx] = 0.0; self.pick_near[idx] = 0; self.pick_grace[idx] = 0; self.pick_got[idx] = 0.0; self.draw[idx] = False; self.holst[idx] = False
        # (walk31 on: four in ten of the unarmed are asked nothing all episode, the others every 5-12 s, not 2-8: asked that often, and
        # told to stand each time, the unarmed all but stopped walking: told 0.8 m/s on the flat, walk28 went 0.46 and walk30 0.16)
        self.tpick[idx] = torch.where(self._rand(k) < (0.0 if self.st.get('often') else 0.4), torch.full((k,), 10 ** 9, device=dv), (60 + 300 * self._rand(k)).long())
        if self.st.get('scen') and self.terrain: self._scen_reset(idx)
        self.load_ema[idx] = 0.5; self.yaw_ema[idx] = 0.0; self.re_on[idx] = False

    def like(self, stage):
        """For tools on another stage's env: the holds and the shooting as the checkpoint's stage has them."""
        self.st = dict(self.st, **{k: STAGES[stage][k] for k in ('shoulder', 'shoot', 'sights', 'leave', 'stops', 'armstops', 'pick', 'trigp', 'jog', 'near', 'grab', 'often', 'take', 'cover', 'run', 'post', 'gait', 'covshare', 'armgrab', 'gaitun', 'gaitfast', 'runshare') if k in STAGES[stage]})
        if self.st.get('pick'): self.pick_auto = False  # (its four inputs fed, nothing asked unless the tool asks)
        self.S['stop'][:] = 1.0 if self.st.get('stops') else 0.0; self.S['stop2'][:] = 1.0 if self.st.get('armstops') else 0.0

    def arm(self, idx, weapon, kg=None, recoil=None, hold=True):
        """For tools: these walkers carry 'rifle', 'pistol' or 'none' (its mass; its recoil, the class's own by default).
        hold: the arms are put in the gun's hold and the other hand fixed to it, as a reset does; False leaves the arms
        where they are and the other hand free (a pistol picked up: the hand is fixed to it once the walker brings it there, _picks)."""
        rif, pis = weapon == 'rifle', weapon == 'pistol'
        self.armed[idx] = rif or pis; self.pistol[idx] = pis
        m_ = self.bmass.clone(); m_[idx, self.gun] = (kg or 3.5) if rif else 0.0; m_[idx, self.pist] = (kg or 1.0) if pis else 0.0; self.bmass[:] = m_
        bi = self.binert.clone()  # (and its inertia, as a reset gives it)
        for b, k0 in ((self.gun, self.gun_kg0), (self.pist, self.pist_kg0)): bi[idx, b] = self.binert0[b] * (m_[idx, b] / k0)[..., None]
        self.binert[:] = bi
        e = self.eq.clone(); e[idx, 0] = rif and hold; e[idx, 1] = pis and hold and bool(self.st.get('shoot')); self.eq[:] = e
        self.gunkg[idx] = float(m_[idx, self.gun].max() + m_[idx, self.pist].max()) if (rif or pis) else 0.0
        self.recoil[idx] = (recoil if recoil is not None else dict(rifle=1.8, pistol=1.5).get(weapon, 0.0)) * float(bool(self.st.get('shoot')))
        self.draw[idx] = bool(pis and not hold)
        if (rif or pis) and hold:  # (in the hold, where the stage has one)
            hold = SHOULDERED if rif and self.st.get('shoulder') else PISTOL_HOLD if pis and self.st.get('shoot') else None
            if hold:
                qn = self.qpos.clone()
                for nm, v in hold.items():
                    qa = self.J[next(i for i, j in enumerate(self.J) if j['name'] == nm)]['qa']
                    qn[idx, qa:qa + len(v)] = torch.tensor(v, device=self.dev)
                self.qpos[:] = qn

    def _next_push(self, idx):
        k = idx.numel()
        self.push_next[idx] = (120 + 240 * self._rand(k)).long() if self.st.get('push') else 10 ** 9  # (2 to 6 s)

    def shove(self, idx, dv, body, dur):
        """Push these walkers: dv [k, 3] the whole body's change of velocity it gives (m/s; the heading frame: x the
        body's right, y up, z back), on the pelvis (body 0) or the chest (1), spread over dur [k] decisions."""
        _, yq = self._heading()
        imp = qrot(yq[idx], dv) * (self.mass * self.mscale[idx])[:, None]
        self.push_f[idx] = imp / (dur.float() * DT)[:, None]
        big = dv.norm(dim=-1) > 0.3  # (a push that counts: over 0.3 m/s)
        self.push_big[idx] = big; self.had_push[idx] = self.had_push[idx] | big
        self.push_b[idx] = body.long(); self.push_left[idx] = dur.long()

    def _gunfit(self, idx):
        """These walkers' guns' numbers into their worlds' models: the support sites, the guns' places in the firing hand."""
        sp = self.spos[idx]; sp[:, self.sup_site, 1] = self.g_supy[idx]; sp[:, self.sup_site, 2] = -self.g_sup[idx]; sp[:, self.psup_site] = self.g_psup[idx]; self.spos[idx] = sp
        k = self.g_grip[idx].shape[0]; off = torch.stack([torch.zeros(k, device=self.dev), self.g_grip[idx][:, 1], self.g_grip[idx][:, 0]], -1)  # (the hand further forward and lower on the gun: the gun's origin back and up in the hand)
        bp = self.bpos[idx]
        for b, bi_ in (('gun', self.gun), ('pistol', self.pist)): bp[:, bi_] = self.gpos0[b][0] + qrot(self.gpos0[b][1].expand(k, 4), off)
        self.bpos[idx] = bp

    def rifle(self, i, butt=None, sup=None, mag=None, grip=None, supy=None, sight=None, psup=None):
        """For tools: walkers i's (a tensor of indices) gun (see GUNS): a rifle's butt behind the origin, its support point ahead
        of it and its height, the magazine well's place in the gun's frame; the firing hand (forward, lower); the sight's
        height over the class's; a pistol's support point in its frame."""
        for t_, v in ((self.g_butt, butt), (self.g_sup, sup), (self.g_supy, supy), (self.g_sh, sight)):
            if v is not None: t_[i] = v
        for t_, v in ((self.g_mag, mag), (self.g_grip, grip), (self.g_psup, psup)):
            if v is not None: t_[i] = torch.tensor(v, device=self.dev)
        self._gunfit(i)

    def weaken(self, i, part, k):
        """For tools: walker i's joints of a part at k of their strength (1 whole). part: all, legs, legL, legR, armL,
        armR, arms, trunk."""
        ends = dict(legL=('thighL', 'shinL', 'footL', 'toeL'), legR=('thighR', 'shinR', 'footR', 'toeR'), armL=('uarmL', 'farmL', 'handL'), armR=('uarmR', 'farmR', 'handR'), trunk=('spine', 'chest', 'neck'))
        ends['legs'] = ends['legL'] + ends['legR']; ends['arms'] = ends['armL'] + ends['armR']; ends['all'] = ('',)
        for w, names in ((self.weak_h, self.jn_h), (self.weak_b, self.jn_b)):
            for c, nm in enumerate(names):
                if any(nm.startswith(e) for e in ends[part]): w[i, c] = k
        for w, names in ((self.bel_h, self.jn_h), (self.bel_b, self.jn_b)):  # (and told so)
            for c, nm in enumerate(names):
                if any(nm.startswith(e) for e in ends[part]): w[i, c] = k

    def _random_pushes(self):
        idx = (self.push_next <= 0).nonzero().squeeze(-1)
        if idx.numel() == 0: return
        k = idx.numel()
        a = self._rand(k) * 2 * math.pi; m = self._rand(k) * self.st['push'] * self.plevel[idx]
        if self.st.get('stuck') and self.terrain: m = m * torch.where(self.kind[idx] == KINDS.index('stairs'), 0.5, 1.0) * torch.where(self.kind[idx] >= len(KINDS), 0.5, 1.0)  # (half on the stairs)
        dv = torch.stack([a.cos() * m, torch.zeros_like(m), a.sin() * m], -1)
        self.shove(idx, dv, (self._rand(k) < 0.5).long(), (3 + 10 * self._rand(k)).long())
        self._next_push(idx)

    def reset(self):
        self._reset(torch.arange(self.n, device=self.dev))
        mjw.kinematics(self.m, self.d)
        if self.terrain: self._steer()
        return self._observe()

    # ------------------------------------------------------------------ physics
    def _sub(self):
        """The four physics steps of a decision, from self.S only (captured as one CUDA graph)."""
        S, n, P = self.S, self.n, self.bid['pelvis']
        S['work'].zero_(); S['effort'].zero_(); S['ankle'].zero_()
        for _ in range(SUB):
            qp, qv, qf = self.qpos, self.qvel, self.qfrc
            # hinges: a PD toward the target, clamped (passive damping: the joints' kv, implicit)
            th = S['kh'] * (S['th'] - qp[:, self.H_qa])
            th = torch.maximum(torch.minimum(th, S['fh']), -S['fh'])
            qf[:, self.H_da] = th
            # balls: toward the target turn, the torque's size clamped
            e = rotvec(qmul(qconj(qp[:, self.B_qa]), S['tb']))
            tb = S['kb'][..., None] * e
            tl = tb.norm(dim=-1, keepdim=True); cap = S['fb'][..., None]
            tb = tb * torch.where(tl > cap, cap / tl.clamp_min(1e-9), torch.ones_like(tl))
            # the stops (a person's back, neck and shoulders): a spring past each, damped
            r = rotvec(qp[:, self.B_qa]); wb = qv[:, self.B_da]
            ex = (r - self.stop_hi).clamp_min(0) + (r - self.stop_lo).clamp_max(0)
            ts = (-(self.stop_k * ex + self.stop_c * wb * (ex != 0).float())).clamp(-0.15 * self.stop_k, 0.15 * self.stop_k)
            qs = qp[:, self.B_qa[self.sh]]; dn = qrot(qs, self.down.expand(n, 2, 3))  # (the upper arms' way in the chest's frame)
            exa = (torch.asin(dn[..., 2].clamp(-1, 1)) - math.radians(ARM_BACK)).clamp_min(0)[..., None]
            ax = torch.cross(dn, self.fwd.expand(n, 2, 3), dim=-1); ax = ax / ax.norm(dim=-1, keepdim=True).clamp_min(1e-6)
            axc = qrot(qconj(qs), ax); wa = (wb[:, self.sh] * axc).sum(-1, keepdim=True)  # (damped about the stop's axis only: the arm's twist is too light for it)
            ta = axc * (ARM_K * exa - ARM_C * wa * (exa > 0).float()).clamp(-0.15 * ARM_K, 0.15 * ARM_K)
            exi = (torch.asin((dn * self.inw).sum(-1).clamp(-1, 1)) - math.radians(ARM_IN)).clamp_min(0)[..., None]  # (across the middle)
            ai = torch.cross(dn, -self.inw.expand(n, 2, 3), dim=-1); ai = qrot(qconj(qs), ai / ai.norm(dim=-1, keepdim=True).clamp_min(1e-6))
            ti = ai * (ARM_K * exi - ARM_C * (wb[:, self.sh] * ai).sum(-1, keepdim=True) * (exi > 0).float()).clamp(-0.15 * ARM_K, 0.15 * ARM_K)
            qsn = qs * torch.where(qs[..., :1] < 0, -1.0, 1.0); tw = 2 * torch.atan2(qsn[..., 2], qsn[..., 0])  # (the turn about its own length)
            ext = (tw - math.radians(ARM_TW)).clamp_min(0) + (tw + math.radians(ARM_TW)).clamp_max(0)
            tt = torch.zeros_like(ta); tt[..., 1] = (-(TW_K * ext + TW_C * wb[:, self.sh][..., 1] * (ext != 0).float())).clamp(-90.0, 90.0)
            tb = tb + (ts + torch.zeros_like(ts).index_add(1, self.sh, ta)) * S['stop'][:, None, None] + torch.zeros_like(ts).index_add(1, self.sh, ti + tt) * S['stop2'][:, None, None]
            qf[:, self.B_da.reshape(-1)] = tb.reshape(n, -1)
            # effort: each joint's torque against its limit, squared, averaged (the energy term's activation part); the ankles' own
            S['effort'].add_(torch.cat([(th / S['fh'].clamp_min(1e-6)) ** 2, (tl.squeeze(-1).clamp(max=1e9) / S['fb'].clamp_min(1e-6)).clamp(max=1) ** 2], -1).mean(-1) / SUB)  # (a dead limb's motors: no torque, none of its limit used)
            S['ankle'].add_((th[:, self.foot_x].abs() / S['fh'][:, self.foot_x]).mean(-1) / SUB)
            # positive mechanical work (for the cost of transport)
            S['work'].add_((th * qv[:, self.H_da]).clamp_min(0).sum(-1) * STEP + (tb * qv[:, self.B_da]).sum(-1).clamp_min(0).sum(-1) * STEP)
            # the assist: the pelvis held up and upright (only while it's up: never a fallen body lifted); the pull
            xf = self.xfrc; xf.zero_()
            a, M = S['assist'], self.mass
            py, pq = qp[:, 1], qp[:, 3:7]
            up = (py > 0.55).float()
            fy = ((self.h0 - py) * 2500 - qv[:, 1] * 300)
            fy = torch.maximum(torch.minimum(fy, 1.2 * M * G * a), -0.5 * M * G * a) * up
            w = qrot(pq, qv[:, 3:6])
            rv = rotvec(qmul(S['yq'], qconj(pq)))
            tq = rv * (900 * a)[:, None] - w * (90 * a)[:, None]
            tl = tq.norm(dim=-1, keepdim=True); capt = (400 * a)[:, None]
            xf[:, P, 3:6] = tq * torch.where(tl > capt, capt / tl.clamp_min(1e-9), torch.ones_like(tl)) * up[:, None]
            pv = S['pull']
            fx = (S['vgoal'][:, 0] - qv[:, 0]) * M * 8 * pv; fz = (S['vgoal'][:, 2] - qv[:, 2]) * M * 8 * pv
            fl = torch.hypot(fx, fz); capf = 0.6 * M * G * pv
            kf = torch.where(fl > capf, capf / fl.clamp_min(1e-9), torch.ones_like(fl)) * up
            xf[:, P, 0] = fx * kf; xf[:, P, 1] = fy; xf[:, P, 2] = fz * kf
            xf[:, P, 0:3] += S['fp']; xf[:, self.bid['chest'], 0:3] += S['fc']  # (pushes)
            xf[:, self.gun] = S['rg']; xf[:, self.pist] = S['rp']                 # (a shot's kick)
            mjw.step(self.m, self.d)
        mjw.kinematics(self.m, self.d)  # (the bodies where the state now has them)

    def _capture(self):
        side = torch.cuda.Stream()
        side.wait_stream(torch.cuda.current_stream())
        snap = (self.qpos.clone(), self.qvel.clone())
        with torch.cuda.stream(side), wp.ScopedStream(wp.stream_from_torch(side), sync_enter=False, sync_exit=False):
            for _ in range(2): self._sub()
        torch.cuda.current_stream().wait_stream(side)
        self.qpos.copy_(snap[0]); self.qvel.copy_(snap[1])
        g = torch.cuda.CUDAGraph()
        with torch.cuda.graph(g, capture_error_mode='thread_local'):
            ws = wp.stream_from_torch(torch.cuda.current_stream())
            wp.capture_begin(stream=ws, external=True)
            try:
                with wp.ScopedStream(ws, sync_enter=False, sync_exit=False):
                    self._sub()
            finally:
                wp.capture_end(stream=ws)
        self.qpos.copy_(snap[0]); self.qvel.copy_(snap[1])
        self.graph = g

    def _targets(self, f):
        """The filtered action [n, ACT] as the motors' targets, gains and limits (into self.S)."""
        S = self.S
        ah = f[:, self.a_h]
        th = torch.where(ah > 0, ah * self.h_hi, -ah * self.h_lo)  # (0: the neutral pose; +1 and -1: the ends of the range)
        rv = f[:, self.a_b] * self.b_rng[:, None]
        nrm = rv.norm(dim=-1, keepdim=True)
        rv = rv * torch.where(nrm > self.b_rng[:, None], self.b_rng[:, None] / nrm.clamp_min(1e-9), torch.ones_like(nrm))
        tb = from_rotvec(rv)
        if self.st.get('shoulder'):
            # (a rifle carrier's arms: 0 the shouldered hold, not hanging; the hinges' +1 and -1 still the ends of the
            # range, the balls' turn taken from the hold)
            rif = (self.armed & ~self.pistol)[:, None]
            two = (self.armed & self.pistol)[:, None] & bool(self.st.get('shoot'))  # (and a pistol carrier's: the two-handed hold)
            c = torch.where(two, self.ph_hv, self.sh_hv); bq = torch.where(two[..., None], self.ph_bq, self.sh_bq); held = rif | two
            if self.st.get('freearm'):  # (the left arm with its hand off the gun: 0 hanging, as an unarmed walker's, so what the unarmed learned of reaching is its own)
                held = torch.cat([held & ~(self.hand_off | self.draw)[:, None], held], -1)
            ahs = ah[:, self.sh_h]
            th[:, self.sh_h] = torch.where(held, c + torch.where(ahs > 0, ahs * (self.h_hi[self.sh_h] - c), -ahs * (self.h_lo[self.sh_h] - c)), th[:, self.sh_h])
            # (the turn from the hold told in the rig's shoulder frame, half a turn about the arm's length from the walker's: as trained)
            tb[:, self.sh_b] = torch.where(held[..., None], qmul(bq, from_rotvec(rv[:, self.sh_b] * torch.tensor([-1.0, 1.0, -1.0], device=self.dev))), tb[:, self.sh_b])
        if self.compat:  # (each hip's three numbers as the ball's target turn (up to 125 degrees), then the hinges' angles that make it: R = Rx(a) Rz(b) Ry(c))
            hv = f[:, self.hip_a] * self.hip_rng; hn = hv.norm(dim=-1, keepdim=True)
            hq = from_rotvec(hv * torch.where(hn > self.hip_rng, self.hip_rng / hn.clamp_min(1e-9), torch.ones_like(hn)))
            w_, x_, y_, z_ = hq.unbind(-1)
            r00, r01, r02 = 1 - 2 * (y_ * y_ + z_ * z_), 2 * (x_ * y_ - w_ * z_), 2 * (x_ * z_ + w_ * y_)
            r11, r21 = 1 - 2 * (x_ * x_ + z_ * z_), 2 * (y_ * z_ + w_ * x_)
            eul = torch.stack([torch.atan2(r21, r11), -torch.asin(r01.clamp(-1, 1)), torch.atan2(r02, r00)], -1)   # [n, 2, 3]: x, z, y
            th[:, self.hip_h.reshape(-1)] = torch.maximum(torch.minimum(eul.reshape(self.n, -1), self.h_hi[self.hip_h.reshape(-1)]), self.h_lo[self.hip_h.reshape(-1)])
        S['th'].copy_(th); S['tb'].copy_(tb)
        s = 0.6 + 0.4 * f[:, self.NA:self.AJ]  # (stiffness 0.2 to 1 a group)
        S['kh'].copy_(self.kp_h * s[:, self.g_h] * self.kps[:, None] * self.weak_h * self.limp[:, None]); S['kb'].copy_(self.kp_b * s[:, self.g_b] * self.kps[:, None] * self.weak_b * self.limp[:, None])
        S['fh'].copy_(self.f_h * self.fs[:, None] * self.weak_h * self.limp[:, None]); S['fb'].copy_(self.f_b * self.fs[:, None] * self.weak_b * self.limp[:, None])

    # ------------------------------------------------------------------ what the walker knows
    def _heading(self):
        pq = self.qpos[:, 3:7]
        f = qrot(pq, self.enz.expand(self.n, 3))
        yaw = torch.atan2(-f[:, 0], -f[:, 2])
        return yaw, yaw_quat(yaw)

    def _steer(self):
        """On the terrain, the turn command keeps each walker heading across its tile and back toward its middle (as the
        game's path follower turns a waypoint into a turn rate)."""
        if self.free_turn: return  # (a tool steering itself)
        yaw, _ = self._heading()
        dx = self.qpos[:, 0] - self.T.origin[self.tile, 0]
        err = torch.remainder((0.3 * dx).clamp(-0.4, 0.4) + self._facing() - yaw + math.pi, 2 * math.pi) - math.pi
        steer = (self.still < 0.5) & ~((self.kind == 0) & bool(self.st.get('omni')))  # (any way: the flat tiles' walkers turn as told)
        tr = torch.where(self.still > 0.5, torch.zeros_like(err), (1.5 * err).clamp(-1, 1))
        self.cmd[:, 2] = torch.where(steer | (self.still > 0.5), tr, self.cmd[:, 2])

    def _facing(self, idx=None):
        """The yaw that sends the commanded velocity across the tile (-z): 0 for straight ahead, pi walking backward."""
        c = self.cmd if idx is None else self.cmd[idx]
        moving = torch.hypot(c[:, 0], c[:, 1]) > 1e-3
        return torch.where(moving, torch.atan2(c[:, 1], c[:, 0]), torch.zeros_like(c[:, 0]))

    def _pain(self, down):
        """What a hurt limb costs this decision (stage 46, PAIN), from the feet on the ground [n, 2] and the joints' torques."""
        dv = self.dev; n = self.n
        ww = lambda g: ((self.weak_h * self.m_part[g][0]).sum(-1) + (self.weak_b * self.m_part[g][1]).sum(-1)) / (self.m_part[g][0].sum() + self.m_part[g][1].sum())
        bad = lambda g: ((1 - ww(g)) / 0.7).clamp(0, 1)
        self.pain_leg = torch.stack([bad('legL'), bad('legR')], -1); arm = torch.stack([bad('armL'), bad('armR')], -1)
        # the share of the weight on each foot: all of it on the only one down; on both, by where the pelvis is between them
        f = self.xpos[:, [self.bid['footL'], self.bid['footR']]][..., [0, 2]]; ax = f[:, 1] - f[:, 0]
        r = (((self.qpos[:, [0, 2]] - f[:, 0]) * ax).sum(-1) / (ax ** 2).sum(-1).clamp_min(1e-4)).clamp(0, 1); both = down.sum(-1) > 1.5
        self.load = torch.where(both[:, None], torch.stack([1 - r, r], -1), down)
        self.load_ema = self.load_ema + (self.load - self.load_ema) * DT
        leg = (self.pain_leg * ((self.load - 0.5) / 0.5).clamp(0, 1)).sum(-1)
        self.idle = (self.pain_leg * ((PAIN['least'] - self.load_ema) / PAIN['least']).clamp(0, 1)).sum(-1)
        S = self.S; th = (S['kh'] * (S['th'] - self.qpos[:, self.H_qa])).abs() / S['fh'].clamp_min(1e-6)
        tb = (S['kb'] * rotvec(qmul(qconj(self.qpos[:, self.B_qa]), S['tb'])).norm(dim=-1)) / S['fb'].clamp_min(1e-6)
        over = lambda g: ((((th.clamp(max=1) - PAIN['arm_free']).clamp_min(0) * self.m_part[g][0]).sum(-1) + ((tb.clamp(max=1) - PAIN['arm_free']).clamp_min(0) * self.m_part[g][1]).sum(-1))
                          / (self.m_part[g][0].sum() + self.m_part[g][1].sum()) / (1 - PAIN['arm_free']))
        ar = (arm * torch.stack([over('armL'), over('armR')], -1)).sum(-1)
        return PAIN['leg'] * leg + PAIN['idle'] * self.idle + PAIN['arm'] * ar

    @staticmethod
    def stride(c):
        """The clock's strides a second for these commands (forward, sideways, turn)."""
        sp = torch.hypot(c[:, 0], c[:, 1]); return 0.75 + 0.2 * sp + 0.1 * (sp - JOG0).clamp_min(0) + 0.1 * c[:, 2].abs()

    def clock(self, c):
        """The walk's clock for these commands in this stage: quicker in a turn with brisk."""
        return self.stride(c) + self._quick(c)

    def _quick(self, c):
        if not self.st.get('brisk'): return 0.0
        return TURN_CLOCK * (c[:, 2].abs() - 0.5).clamp_min(0) * (torch.hypot(c[:, 0], c[:, 1]) < 1.8).float()

    def _jog(self):
        """How far past a walk each is told to go: 0 at JOG0 and under, 1 at 2.5 m/s."""
        return ((torch.hypot(self.cmd[:, 0], self.cmd[:, 1]) - JOG0) / 1.3).clamp(0, 1)

    def _gait(self):
        """Stage 29's clock by the speed told: how far it is a run (0 a walk under 1.7 m/s, 1 over 2.1), strides a second, the share of a stride a foot is down."""
        v = torch.hypot(self.cmd[:, 0], self.cmd[:, 1]); g = ((v - 1.7) / 0.4).clamp(0, 1)
        return g, (1 - g) * (0.62 + 0.27 * v) + g * (1.25 + 0.07 * v) + 0.1 * self.cmd[:, 2].abs(), (1 - g) * (0.66 - 0.04 * v) + g * (0.38 - 0.04 * (v - 2.2))

    def _walkclock(self):
        """Who keeps the walk's clock in a stage with the gait's: the armed (gaitun), but not the armed told over 1.8 m/s (gaitfast: the gun carried lowered, the gait expert's)."""
        m = self.armed & bool(self.st.get('gaitun'))
        if self.st.get('gaitfast'): m = m & ~(torch.hypot(self.cmd[:, 0], self.cmd[:, 1]) > 1.8)
        return m

    def _clock(self):
        """sin and cos of each leg's phase (the right half a cycle on), and how much each leg is in stance (smooth, duty 0.6)."""
        ph = torch.stack([self.phase, self.phase + 0.5], -1) * 2 * math.pi
        sc = torch.stack([ph[:, 0].sin(), ph[:, 0].cos(), ph[:, 1].sin(), ph[:, 1].cos()], -1)
        half = ((0.6 - 0.25 * self._jog()) * math.pi)[:, None]  # (half the stance, as an angle: duty 0.6, 0.35 at a jog)
        if self.st.get('gait'): half = torch.where(self._walkclock()[:, None], half, (self._gait()[2] * math.pi)[:, None])
        stance = torch.sigmoid(8 * (torch.cos(ph - half) - torch.cos(half)))
        still = self.still[:, None] > 0.5
        sc = torch.where(still, torch.zeros_like(sc), sc); stance = torch.where(still, torch.ones_like(stance), stance)
        return sc, stance

    def _observe(self, noise=True):
        n, qp, qv = self.n, self.qpos, self.qvel
        pq = qp[:, 3:7]
        _, yq = self._heading()
        iy = qconj(yq)
        grav = qrot(qconj(pq), -self.ey.expand(n, 3))
        v = qrot(iy, qv[:, 0:3]); w = qrot(iy, qrot(pq, qv[:, 3:6]))
        jb = rot6(qp[:, [self.J[i]['qa'] + k for i in self.Bo for k in range(4)]].reshape(n, len(self.Bo), 4))
        # (joint positions in J order: a ball's 6, a hinge's 1)
        parts = []
        bi = hi = 0
        if self.compat:  # (each hip as the ball it stands for: R = Rx Rz Ry; its turn rate in the thigh's own frame)
            ang = qp[:, self.hip_qa]; rate = qv[:, 6:self.nvw][:, self.hip_da]
            ex, ey_, ez = (torch.tensor(v, device=self.dev) for v in ([1.0, 0, 0], [0.0, 1, 0], [0.0, 0, 1]))
            qx, qz, qy = from_rotvec(ang[..., 0:1] * ex), from_rotvec(ang[..., 1:2] * ez), from_rotvec(ang[..., 2:3] * ey_)
            hipq = rot6(qmul(qmul(qx, qz), qy))
            hipw = qrot(qconj(qy), qrot(qconj(qz), rate[..., 0:1] * ex) + rate[..., 1:2] * ez) + rate[..., 2:3] * ey_
        for i, j in enumerate(self.J):
            if self.compat and i in self.hip_rest: continue
            if self.compat and i in self.hip_first: parts.append(hipq[:, self.hip_first[i]])
            elif j['type'] == 'ball': parts.append(jb[:, bi]); bi += 1
            else: parts.append(qp[:, j['qa']:j['qa'] + 1])
        jq = torch.cat(parts, -1); jv = qv[:, 6:self.nvw]
        if self.compat: jv = jv.clone(); jv[:, self.hip_da.reshape(-1)] = hipw.reshape(n, -1)
        if self.st.get('shoulder'):  # (an arm in a hold: its shoulder seen in the rig's frame, as its action is told, _apply: half a turn about the arm's length)
            held = ((self.armed & ~self.pistol) | (self.armed & self.pistol & bool(self.st.get('shoot'))))[:, None]
            fa = (self.hand_off | self.draw)[:, None] & bool(self.st.get('pouch'))  # (the left arm told as an unarmed one: seen as one)
            jq = torch.where(held, jq * torch.where(fa, self.roll_qR, self.roll_q), jq); jv = torch.where(held, jv * torch.where(fa, self.roll_vR, self.roll_v), jv)
        if noise and self.st['dr']:
            jq = jq + (self._rand(n, jq.shape[1]) * 2 - 1) * 0.01; jv = jv + (self._rand(n, jv.shape[1]) * 2 - 1) * 0.1
        sc, _ = self._clock()
        grid, gp = self._scan_ground()
        fg = self._ground(self.gxpos[:, self.foot_gs, 0], self.gxpos[:, self.foot_gs, 2])
        scan = torch.cat([grid, fg], -1) - qp[:, 1:2]
        if noise and self.st['dr']:  # (§4.4: each point ±2 cm, the whole scan ±3 cm)
            scan = scan + (self._rand(n, scan.shape[1]) * 2 - 1) * 0.02 + (self._rand(n, 1) * 2 - 1) * 0.03
        armed = self.armed.float()[:, None]
        seen = self._aim_seen()
        rdy = self.ready.float()[:, None]
        aim_g = qrot(qconj(self._gunq()), seen) * armed * rdy  # (the aim as the gun sees it: the game has the gun's pose; none when it is not ready)
        gap = torch.where(self.pistol, GAP['pistol'], GAP['rifle']).float()
        dep = self.depth[:, None]; kin = (self.recoil * self.kick / 10)[:, None] * armed * rdy * float(bool(self.st.get('shoot')))
        p_in, a_in, w_in, t_in = self.pistol.float()[:, None], armed, self.want.float()[:, None], (self.tol * 5)[:, None] * armed
        if self.st.get('getup'):
            # (getting up: five inputs the walker has and this model has no use for tell it each part's strength, 0 whole, 1 at
            # half strength ((1 - strength) x 2): the crouch's, the trunk's; the pistol's and the armed flag's, the left and
            # right leg's; the shot asked for and its tolerance, the left and right arm's. The pairs swap under the mirror. So it
            # can rise fast when strong and carefully when weak, round a damaged limb; at full strength it sees what getup9 saw)
            tell = lambda g: (1 - ((self.weak_h * self.m_part[g][0]).sum(-1, keepdim=True) + (self.weak_b * self.m_part[g][1]).sum(-1, keepdim=True)) / (self.m_part[g][0].sum() + self.m_part[g][1].sum())) * 2
            dep, p_in, a_in, w_in, t_in = tell('trunk'), tell('legL'), tell('legR'), tell('armL'), tell('armR')
            if self.st.get('tired'): kin = self.tired[:, None]
        pk = [qrot(iy, self.pick_p - qp[:, 0:3]) * self.pick.float()[:, None], (self.pick_hand * self.pick.float())[:, None]] if self.st.get('pick') else []
        cv = []
        if self.st.get('cover'):
            has = ((self.cov_kind > 0) & self.armed).float(); cn = (self.cov_kind == 1).float() * has; lw = (self.cov_kind == 2).float() * has
            rr = torch.stack([-self.cov_f[:, 2], torch.zeros(n, device=self.dev), self.cov_f[:, 0]], -1); rel = qp[:, 0:3] - self.cov_o
            cv = [torch.stack([self.cov_side * cn, lw, (self.cov_edge - (rel * rr).sum(-1)) * cn, (self.cov_d - (rel * self.cov_f).sum(-1)) * has, self.cov_top * lw], -1)]
        hu = []
        if self.st.get('hurt') and not self.st.get('getup'):
            if not cv: cv = [torch.zeros(n, 5, device=self.dev)]
            tl_ = lambda g: (1 - ((self.bel_h * self.m_part[g][0]).sum(-1, keepdim=True) + (self.bel_b * self.m_part[g][1]).sum(-1, keepdim=True)) / (self.m_part[g][0].sum() + self.m_part[g][1].sum())) * 2
            hu = [tl_(g) for g in ('trunk', 'legL', 'legR', 'armL', 'armR')]
        hr = [torch.cat([self._turn_left(), (self.pick & self.pick_rot).float()[:, None]], -1)] if self.st.get('hrot') else []
        gn = []
        if self.st.get('guns'):
            rf = (self.armed & ~self.pistol).float(); af = self.armed.float(); pi_ = self.pistol
            gn = [torch.stack([(self.g_butt - STOCK[0][2]) * 10 * rf, torch.where(pi_, -self.g_psup[:, 2] + PSUP[2], self.g_sup + RSUP[2]) * 10 * af, self.g_grip[:, 0] * 10 * af, self.g_grip[:, 1] * 10 * af,
                              torch.where(pi_, self.g_psup[:, 1] - PSUP[1], self.g_supy - RSUP[1]) * 10 * af, self.g_sh * 10 * af, (self.gunkg / torch.where(pi_, 1.0, 3.5) - 1) * af], -1)]
        return torch.cat([(qp[:, 1] - gp)[:, None], grav, v, w, jq, jv, self.last[:, :self.AJ], self.filt[:, :self.AJ], self.cmd, sc, self.still[:, None], scan.clamp(-1.5, 0.5), dep,
                          self._aim_h(seen) * rdy, p_in, a_in,
                          aim_g, w_in, t_in, (self.cool.float() / gap)[:, None] * armed, self.last[:, self.AJ:], self.sigma[:, None] * 10, self.lean[:, None], kin, rdy * armed] + pk + cv + hu + gn + hr, -1)

    @property
    def tile(self): return self.kind * LEVELS + self.level

    def _ground(self, x, z, tile=None):
        """The ground under world points [n, P] (each walker on its own tile, or on these; 0 on the flat floor)."""
        if not self.terrain: return torch.zeros_like(x)
        return self.T.ground(self.tile if tile is None else tile, x, z)

    def _scan_ground(self):
        """The ground under the height scan's grid (the heading frame about the pelvis) and under the pelvis."""
        qp = self.qpos; yaw, _ = self._heading()
        lx, lz = self.T.scan_local[:, 0], self.T.scan_local[:, 2]
        c, s = yaw.cos()[:, None], yaw.sin()[:, None]
        px = qp[:, 0:1] + lx * c + lz * s; pz = qp[:, 2:3] - lx * s + lz * c
        g = self._ground(torch.cat([px, qp[:, 0:1]], -1), torch.cat([pz, qp[:, 2:3]], -1))
        return g[:, :-1], g[:, -1]

    def _feet(self):
        """Each foot's lowest point above the ground under it, its sole's position, its forefoot above the ground, its heel
        above the ground; the ground under its heel, sole and forefoot ([n, 2, 3])."""
        gp = self.gxpos[:, self.foot_gs]                                   # [n, 6, 3]
        gnd = self._ground(gp[..., 0], gp[..., 2])                         # [n, 6]
        h = (gp[..., 1] - self.foot_r - gnd).view(-1, 2, 3)
        return h.min(-1).values, gp[:, [1, 4]], h[..., 2], h[..., 0], gnd.view(-1, 2, 3)

    @property
    def priv(self):
        low = self._feet()[0]
        down = (low < 0.02).float()
        return torch.cat([torch.full((self.n, 1), self.assist, device=self.dev), self.kps[:, None], self.fs[:, None], down[:, 0:1], down[:, 1:2], low[:, 0:1], low[:, 1:2],
                          torch.full((self.n, 1), self.assist * self.st['pull'], device=self.dev), self.fric[:, None], self.lat.float()[:, None], self.mscale[:, None], self._push_priv(), self.gunkg[:, None] / 5, self.recoil[:, None] / 5,
                          qrot(qconj(self._gunq()), self.aimw) * self.armed[:, None].float() * float(bool(self.st.get('sights')))], -1)

    def _push_priv(self):
        """The push now on each walker, for the critic: its force in the heading frame in body weights, whether it's on the pelvis, on the chest."""
        on = (self.push_left > 0).float()
        _, yq = self._heading()
        f = qrot(qconj(yq), self.push_f) * (on / (self.mass * G))[:, None]
        return torch.cat([f, (on * (self.push_b == 0))[:, None], (on * (self.push_b == 1))[:, None]], -1)

    def obs_mirror(self, o): return self.mo(o)
    def act_mirror(self, a): return self.ma(a)
    def priv_mirror(self, p): return self.mp(p)

    # ------------------------------------------------------------------ a decision
    def step(self, act):
        n, dv = self.n, self.dev
        # (the trigger drawn, as training draws it, unless the trainer has (trig_draw False): a decision 60 times a second for a gun
        # that cycles in 6-8 of them, so a pull 3 times in 10 fires nearly every cycle and training never asks for more than that.
        # Taken only when more likely than not, walk27 fired 1.53 shots a second standing with the rifle at 11.5 degrees and
        # hit 68% of the targets; drawn, 3.70 and 99%. The game draws it the same: the logit's sigmoid from stage 21, before it
        # the output plus noise of 0.25, over 0)
        if self.trig_draw and act.shape[1] == self.ACT:
            tg = act[:, self.AJ]
            tg = torch.where(torch.rand_like(tg) < torch.sigmoid(tg), 1.0, -1.0) if self.st.get('trigp') else tg + 0.25 * torch.randn_like(tg)
            act = torch.cat([act[:, :self.AJ], tg[:, None]], -1)
        a = act.clamp(-1, 1)
        if self.st.get('hurt') and not self.st.get('getup') and not self.hold:  # (the hit lands; told of it a little after; a hurt leg asked no run)
            on = (self.t >= self.hurt_at)[:, None]; self.weak_h = torch.where(on, self.hurt_h, torch.ones_like(self.hurt_h)); self.weak_b = torch.where(on, self.hurt_b, torch.ones_like(self.hurt_b))
            tl = (self.t >= self.hurt_tell)[:, None]; self.bel_h = torch.where(tl, self.hurt_h, torch.ones_like(self.hurt_h)); self.bel_b = torch.where(tl, self.hurt_b, torch.ones_like(self.hurt_b))
            cap = (self.t >= self.hurt_tell) & (self.hurt_leg < 0.6); c0 = self.cmd.clone(); c0[:, 0] = torch.where(cap, c0[:, 0].clamp(max=HURT_V), c0[:, 0]); self.cmd = c0
        if self.st.get('carry'): self.want = self.want & False; self.ready = self.ready & False  # (the gait's armed: the gun carried lowered, never a shot asked for; --st armed=0.3,carry=1)
        if self.st.get('jog'):  # (the gun lowered at a jog, no shot asked for)
            fast = torch.hypot(self.cmd[:, 0], self.cmd[:, 1]) > 1.8; self.want = self.want & ~fast; self.ready = self.ready & ~fast
        if self.st.get('trigp') and a.shape[1] == self.ACT: a = torch.cat([a[:, :self.AJ], torch.where(a[:, self.AJ:] > 0, 1.0, -1.0)], -1)
        if a.shape[1] < self.ACT: a = torch.cat([a, -torch.ones(n, self.ACT - a.shape[1], device=dv)], -1)  # (a policy from before the trigger: never fires)
        self.prev_act.copy_(self.last); self.last.copy_(a)
        used = torch.where(self.lat[:, None], self.lag, a); self.lag.copy_(a)  # (a delayed walker acts on its last decision)
        # the trigger: a shot when asked by the policy and the gun has cycled; a hit within the tolerance of the aim (the
        # bore as it is now, before the kick)
        shoot = bool(self.st.get('shoot'))
        gq0 = self._gunq()
        e_shot = torch.acos((qrot(gq0, self.enz.expand(n, 3)) * self.aimw).sum(-1).clamp(-1, 1))
        # (a shot only when one is asked for: the request is the game's leave to fire, and it holds the trigger otherwise;
        # a pull with none asked for still costs, so the trigger keeps quiet. walk20 fired 0.4-2.3 unasked shots a second
        # walking armed, and about 2.6 through a scripted run, each one a kick)
        pull = self.armed & (used[:, self.AJ] > 0) & (self.cool <= 0) & shoot
        fire = pull & (self.want | (not self.st.get('leave')))
        if self.st.get('cover'): self.cov_expo, self.cov_clear = self._cover()
        hit = fire & self.want & (e_shot < self.tol) & self.cov_clear
        self.hit_aim |= hit
        self.cool = torch.where(fire, torch.where(self.pistol, GAP['pistol'], GAP['rifle']), self.cool - 1).clamp_min(0)
        # (dry shots: one in twenty with no kick, and now and then (once in ~8 s) a spell of 1-2 s with none: a misfire, an
        # empty magazine. walk20 leant on the kick it was told to expect: with it taken away a rifle told 7.62 walked 2.6 m
        # forward in 8 s, and told 15 N s 62% fell)
        if self.st.get('dry'):
            self.dry_t = torch.where(self._rand(n) < 0.002, (60 + 60 * self._rand(n)).long(), (self.dry_t - 1).clamp_min(0))
            wet = ((self.dry_t <= 0) & (self._rand(n) >= 0.05)).float()
        else:
            wet = 1.0
        imp = (self.recoil * self.kick / DT * fire.float() * wet)[:, None]
        kick = torch.cat([qrot(gq0, -self.enz.expand(n, 3)) * imp * 0.9, qrot(gq0, torch.tensor([1.0, 0.0, 0.0], device=dv).expand(n, 3)) * imp * (KICK_UP if self.st.get('sights') else 0.12)], -1)
        self.S['rg'].copy_(kick * (~self.pistol)[:, None]); self.S['rp'].copy_(kick * self.pistol[:, None])
        if self.st.get('getup'): self.limp = torch.where(self.settle > 0, 0.03, 1.0); self.settle = (self.settle - 1).clamp_min(0)
        self.filt.add_(self.alpha * (used - self.filt))
        self._targets(self.filt)
        yaw, yq = self._heading()
        S = self.S
        S['yq'].copy_(yq)
        S['assist'].fill_(self.assist); S['pull'].fill_(self.assist * self.st['pull'])
        fw = qrot(yq, torch.stack([self.cmd[:, 1], torch.zeros_like(self.cmd[:, 0]), -self.cmd[:, 0]], -1))  # (the command in the world)
        S['vgoal'].copy_(fw)
        on = (self.push_left > 0)[:, None]
        S['fp'].copy_(self.push_f * (on & (self.push_b == 0)[:, None])); S['fc'].copy_(self.push_f * (on & (self.push_b == 1)[:, None]))
        if self.st.get('getup'):  # (a lift at the chest, LIFT of its weight at most, less as it copes: each walker's own share, plevel 0 all of it, 1 none)
            S['fc'][:, 1] = (1 - self.plevel) * LIFT * self.mass * self.mscale * G * (self.settle <= 0).float()
        if self.graphs:
            if self.graph is None: self._capture()
            self.graph.replay()
        else:
            self._sub()
        if self.st.get('gait'): self.freq = torch.where(self._walkclock(), self.stride(self.cmd), self._gait()[1]) + self._quick(self.cmd)
        self.phase.add_(self.freq * DT).remainder_(1.0)
        self.t += 1; self.tcmd -= 1
        self.push_left.sub_(1).clamp_(min=0); self.push_next -= 1
        self.since_push = torch.where((self.push_left > 0) & self.push_big, torch.zeros_like(self.since_push), self.since_push + 1)
        # ---- reward (§4.2)
        qp, qv = self.qpos, self.qvel
        yaw, yq = self._heading(); iy = qconj(yq)
        v = qrot(iy, qv[:, 0:3]); w = qrot(iy, qrot(qp[:, 3:7], qv[:, 3:6]))
        fwd, side = -v[:, 2], v[:, 0]
        ev = (fwd - self.cmd[:, 0]) ** 2 + (side - self.cmd[:, 1]) ** 2
        ew = (w[:, 1] - self.cmd[:, 2]) ** 2
        r_vel = torch.exp(-ev / 0.25); r_turn = torch.exp(-ew / 0.5)
        r_fine = torch.exp(-ev / 0.02)
        if self.st.get('cover') and not self.st.get('post'):  # (behind cover: free to step within COVER room of where it stood)
            cvf = ((self.cov_kind > 0) & self.armed & ((qp[:, [0, 2]] - self.cov_o[:, [0, 2]]).norm(dim=-1) < COVER['room'])).float()
            r_vel = r_vel * (1 - cvf) + cvf  # (and close: the wide term pays 85% at 0.2 m/s off, so the walkers settled 40% slow)  # (legged_gym's widths, not the design's 0.25 m/s: at 0.25 a standing walker told 0.8 m/s gets e^-10, nothing to climb)
        chest_up = qrot(self.xquat[:, self.bid['chest']], self.ey.expand(n, 3))[:, 1].clamp(-1, 1)
        r_up = 1 - torch.acos(chest_up) / math.pi
        # the head level (to see where it's going): its up more than 20 degrees off the world's, the excess in radians
        head_up = qrot(self.xquat[:, self.bid['neck']], self.ey.expand(n, 3))[:, 1].clamp(-1, 1)
        p_level = (torch.acos(head_up) - torch.where(self.armed & self.want & bool(self.st.get('sights')), 1.1, 0.35)).clamp_min(0)  # (a head down on the sights may tilt further)
        low, sole, fore, heel, g3 = self._feet()
        down = (low < 0.02).float()
        # foot support (§4.2): a foot down with some of its heel, sole or forefoot over a drop (half off a step)
        p_support = (down * ((g3.amax(-1, keepdim=True) - g3) > 0.03).float().mean(-1)).sum(-1)
        vfoot = (sole - self.feet_prev) / DT; vfoot = torch.where(self.fresh[:, None, None], torch.zeros_like(vfoot), vfoot)
        self.feet_prev.copy_(sole)
        self.fresh2 = self.fresh | self.fresh_1; self.fresh_1 = self.fresh.clone()  # (just reset, or one decision since: no acceleration yet)
        vxz = (vfoot[..., 0] ** 2 + vfoot[..., 2] ** 2).clamp(max=4.0)
        p_slip = (down * vxz).sum(-1)
        _, stance = self._clock()
        r_clock = ((1 - stance) * (1 - down) + stance * torch.exp(-vxz / 0.05)).mean(-1)
        r_clock_w = r_clock
        if self.st.get('gait'): r_clock = ((1 - stance) * (1 - down) + stance * down * torch.exp(-vxz / 0.05)).mean(-1)
        if self.st.get('sit'): r_clock = torch.where(self._walkclock(), r_clock_w, r_clock)
        p_clear = ((1 - stance) * ((0.04 - fore).clamp_min(0) / 0.04)).sum(-1)
        p_smooth = ((self.last - self.prev_act)[:, :self.AJ] ** 2).mean(-1)
        hq = qp[:, self.Ho_qa]; mid = (self.ho_lo + self.ho_hi) / 2; half = (self.ho_hi - self.ho_lo) / 2
        p_lim = ((((hq - mid).abs() / half) - 0.9).clamp_min(0) / 0.1).sum(-1)
        # (the ball joints too: a joint's stop holds a body part for free, and the head lay on the neck's)
        p_lim = p_lim + (((rotvec(qp[:, self.B_qa]).norm(dim=-1) / self.b_rng) - 0.9).clamp_min(0) / 0.1).sum(-1)
        cot = S['work'] / DT / (self.mass * G * torch.clamp(torch.hypot(self.cmd[:, 0], self.cmd[:, 1]), min=0.5))
        p_energy = cot + EFFORT * S['effort']  # (weighed less the deeper the crouch: a crouch needs the torque, and at full weight it isn't worth holding)
        # the head steady (§4.2): its acceleration, and its pitching and rolling, in the heading frame
        hb = self.bid['neck']
        hp, hq = self.xpos[:, hb], self.xquat[:, hb]
        hv = (hp - self.head_p) / DT; ha = (hv - self.head_v) / DT
        hw = qrot(iy, rotvec(qmul(hq, qconj(self.head_q))) / DT)
        p_head = 0.01 * (ha ** 2).sum(-1).clamp(max=1e4) + (hw[:, 0] ** 2 + hw[:, 2] ** 2).clamp(max=100)
        # the whole body's spin about the vertical through its centre of mass, past what the commanded turn needs (§4.2:
        # legs swinging unopposed spin the body; arms swinging against them cancel it). From the links' motion alone.
        bm = self.bmass[:, 1:]; xi = self.xipos[:, 1:]
        c = (bm[..., None] * xi).sum(1) / bm.sum(1, keepdim=True)
        vi = (xi - self.xi_prev[:, 1:]) / DT; vc = (bm[..., None] * vi).sum(1) / bm.sum(1, keepdim=True)
        r_ = xi - c[:, None]; v_ = vi - vc[:, None]
        Ly = (bm * (r_[..., 2] * v_[..., 0] - r_[..., 0] * v_[..., 2])).sum(-1)
        Iy = (bm * (r_[..., 0] ** 2 + r_[..., 2] ** 2)).sum(-1)
        p_angmom = (Ly / Iy.clamp_min(1e-3) - self.cmd[:, 2]).clamp(-10, 10) ** 2
        stale = self.fresh2
        p_head = torch.where(stale, torch.zeros_like(p_head), p_head); p_angmom = torch.where(stale, torch.zeros_like(p_angmom), p_angmom)
        self.head_v.copy_(torch.where(self.fresh[:, None], torch.zeros_like(hv), hv)); self.head_p.copy_(hp); self.head_q.copy_(hq); self.xi_prev.copy_(self.xipos)
        heel_down = heel < 0.02
        # the legs apart: each left part against each right one, closer than 1 cm (or into it), 1 a pair at touching
        p_legs = torch.zeros(n, device=dv)
        ends = [(self.xpos[:, l] + qrot(self.xquat[:, l], a.expand(n, 3)), self.xpos[:, l] + qrot(self.xquat[:, l], e.expand(n, 3)),
                 self.xpos[:, r_] + qrot(self.xquat[:, r_], (a * torch.tensor([-1.0, 1, 1], device=dv)).expand(n, 3)), self.xpos[:, r_] + qrot(self.xquat[:, r_], (e * torch.tensor([-1.0, 1, 1], device=dv)).expand(n, 3)), rad)
                for l, r_, a, e, rad in self.legseg]
        for a1, b1, _, _, r1 in ends:
            for _, _, a2, b2, r2 in ends:
                p_legs = p_legs + ((0.01 - (segdist(a1, b1, a2, b2) - r1 - r2)) / 0.01).clamp(0, 3)
        # the posture: the upper arms (not one holding a gun up: the rifle both, a pistol the right) and the trunk, turned past their free room
        ang = rotvec(qp[:, self.B_qa]).norm(dim=-1)
        armed = self.armed.float(); rifle = (self.armed & ~self.pistol).float(); jf = self._jog()
        two = armed if self.st.get('shoot') else rifle  # (holding with both hands: the rifle; from stage 9 the pistol too)
        free_arm = torch.stack([1 - two, 1 - armed], -1)  # (left, right)
        pkf = self.pick.float(); free_arm = free_arm * torch.stack([1 - pkf * (self.pick_hand < 0).float(), 1 - pkf * (self.pick_hand > 0).float()], -1)  # (not the arm reaching for an item)
        p_pose = ((free_arm * (ang[:, self.pose_arm] - POSE_FREE['uarm'] - 0.5 * jf[:, None]).clamp_min(0) ** 2).sum(-1)
                  + ((ang[:, self.pose_trunk] - (torch.where(self.armed, POSE_FREE['trunk_armed'], POSE_FREE['trunk']) + (0.4 * self.depth + 0.4 * self.lean.abs()) * float(bool(self.st.get('lean'))) + 0.2 * jf)[:, None]).clamp_min(0) ** 2).sum(-1) * (1 - pkf * self.pick_depth))
        # (the arm not asked to reach: past 0.6 rad from hanging, the excess squared, a cost of its own while asked (r_pick))
        p_other = (ang[:, self.pose_arm][torch.arange(n, device=dv), (self.pick_hand < 0).long()] - 0.6).clamp_min(0) ** 2
        # (and either upper arm turned about its own length more than a quarter turn either way: a shoulder's reach)
        uq = qp[:, self.B_qa][:, self.pose_arm]; uq = torch.where(uq[..., :1] < 0, -uq, uq)
        twist = 2 * torch.atan2(uq[..., 2], uq[..., 0])
        p_twist = ((twist.abs() - TWIST).clamp_min(0) ** 2).sum(-1) * float(bool(self.st.get('twist')))
        # (the arched back: the chest's joint bent back past 10 degrees (more as an armed walker's aim rises), and the pelvis
        # tipped forward past 5 degrees (more the deeper it crouches). walk18 stood with the pelvis 9-14 degrees forward,
        # the spine's joint 10-18 forward and the chest's 33-39 back, 50 its limit)
        tq = qp[:, self.B_qa][:, self.pose_trunk[1]]; back = rotvec(tq)[:, 0]
        pu = qrot(qconj(self._heading()[1]), qrot(qp[:, 3:7], self.ey.expand(n, 3))); tip = torch.atan2(-pu[:, 2], pu[:, 1])
        up_aim = torch.asin(self.aimw[:, 1].clamp(-1, 1)).clamp_min(0) * self.armed.float()
        p_arch = ((back - (0.17 + 0.5 * up_aim)).clamp_min(0) ** 2 + (tip - (0.09 + 0.3 * self.depth)).clamp_min(0) ** 2) * float(bool(self.st.get('arch')))
        # (leaning back, armed7 and reach20 on (back, a key: the cost a radian): armed6 stood and shot with the chest 3-12 degrees back of upright and
        # the pelvis tipped 4-10 back, the gun's weight held by standing behind it, and went further back as the kick grew. The chest's
        # tilt back in the heading's frame and the pelvis's, each past 2 degrees (the chest's more as the aim rises), cost)
        cu_b = qrot(qconj(self._heading()[1]), qrot(self.xquat[:, self.bid['chest']], self.ey.expand(n, 3)))
        p_back = ((torch.atan2(cu_b[:, 2], cu_b[:, 1]) - 0.035 - 0.5 * up_aim).clamp_min(0) + (-tip - 0.035).clamp_min(0)) * float(self.st.get('back', 0.0))
        p_pose = p_pose * float(bool(self.st.get('pose')))
        # the aim: the gun's bore (its -z: the rifle's or the pistol's) against the target's direction
        bore = qrot(self._gunq(), self.enz.expand(n, 3))
        e_aim = torch.acos((bore * self._aim_eff()).sum(-1).clamp(-1, 1))
        # (three widths: about 1 rad, 18 and 6 degrees; the wide one so a gun pointing well off still has a way to climb)
        gate = torch.where((self.cov_kind > 0) & self.armed & self.want, self.cov_clear.float(), torch.ones(n, device=dv)) if self.st.get('cover') else torch.ones(n, device=dv)  # (stage 28: the fine terms need a clear line while a shot is asked)
        r_aim = armed * (W['aim_wide'] * torch.exp(-e_aim ** 2 / 1.0) + gate * (W['aim'] * torch.exp(-e_aim ** 2 / 0.1) + W['aim_fine'] * torch.exp(-e_aim ** 2 / 0.01)))
        # the rifle shouldered: the stock in the shoulder's pocket (widths 50, 15 and 5 cm: walker-m8a carried it 50-65 cm
        # off, at the hip), the forend on the chest's line (20 cm: the arms may swing the muzzle some way off it to aim)
        e_stock, e_fore = self._shoulder_err()
        r_shoulder = two * float(bool(self.st.get('shoulder'))) * (W['shoulder_wide'] * (torch.exp(-e_stock ** 2 / 0.25) + torch.exp(-e_stock ** 2 / 0.0225))
                                                                    + W['shoulder'] * torch.exp(-e_stock ** 2 / 0.0025) + W['forend'] * torch.where(self.ready, torch.exp(-e_fore ** 2 / 0.04), torch.ones_like(e_fore)))  # (not ready: the forend free to drop, the butt still at the shoulder: walk23's rifle came down 18 degrees of the 45 told, the forend's place holding it level)
        # the sights: the eye on the sight line while a shot is asked for (a slope from 30 cm off, widths 15 and 4 cm: with the two widths alone the rifle came 4 cm of 22 in 45 min), the head facing along the bore
        e_sight = torch.zeros(n, device=dv)
        if self.st.get('sights'):
            e_sight, gaze = self._sight_err(); wa = (self.armed & self.want).float()
            r_shoulder = r_shoulder + wa * gate * (W['sight_far'] * (1 - e_sight / 0.3).clamp_min(0) + W['sight_wide'] * torch.exp(-e_sight ** 2 / 0.0225) + W['sight'] * torch.exp(-e_sight ** 2 / 0.0016) + W['gaze'] * torch.exp(-gaze ** 2 / 0.09))
        # the shots: a hit asked for, a miss, a shot nobody asked for
        r_shot = W['hit'] * hit.float() - W['miss'] * (fire & self.want & ~hit).float() * (1 + 2 * ((e_shot - self.tol) / 0.2).clamp(0, 1) * float(bool(self.st.get('ready')))) - W['unasked'] * (pull & ~self.want).float()  # (stage 12: a miss costs up to three times as much the wider it is: walk22 fired with the bore 11-25 degrees off)
        # (and the bore held inside the tolerance while a shot is asked for)
        r_gun = r_aim + r_shoulder + W['on_target'] * gate * (self.want & (e_aim < self.tol)).float() * float(shoot)
        # (a shot's kick: for RECOVER decisions these are paid no lower than they stood before the shot)
        if self.st.get('sights'):
            self.latch = torch.where(fire & self.want, torch.maximum(self.r_gun, torch.where(self.since_shot < RECOVER, 0.97 * self.latch, torch.zeros_like(self.latch))), self.latch)  # (in a string of shots: the stand before the string, fading 3% a shot)
            self.since_shot = torch.where(fire & self.want, torch.zeros_like(self.since_shot), self.since_shot + 1)
            self.r_gun.copy_(r_gun)
            r_gun = torch.where(self.since_shot < RECOVER, torch.maximum(r_gun, self.latch), r_gun)
        r_gun = torch.where(self.pick & self.armed & (self.pick_body | bool(self.st.get('armgrab'))), torch.maximum(r_gun, self.reach_latch), r_gun)  # (a hand asked off the gun)
        if self.st.get('regrab'): r_gun = torch.where(self.draw & self.armed, 0.4 * r_gun, r_gun)  # (the hand not back on the gun)
        if self.st.get('leave'):  # (the gun's rewards in full only at the speed told: walk20's armed went 70-80% of it forward, 60% sideways, 35% backward)
            r_gun = r_gun * (0.3 + 0.7 * r_vel)
        # (and the trigger itself, every decision: for it with a shot asked for and the bore inside the tolerance, against
        # it otherwise. A shot's own reward teaches little about holding fire: one decision's pause only puts the shot off)
        r_shot = r_shot + W['trig'] * used[:, self.AJ] * torch.where(self.want & (e_shot < self.tol) & (gate > 0.5), 1.0, -1.0) * armed * float(shoot)
        _, gpel = self._scan_ground() if self.terrain else (None, torch.zeros(n, device=dv))
        head = self.xpos[:, self.bid['neck'], 1] + 0.19 - gpel  # (above the ground under the pelvis)
        pk = self.pick.float(); pw = self.pick & (~self.pick_body | bool(self.st.get('grab'))); pkw = pw.float(); loose = pw | (self.pick_grace > 0)
        fell = (head < torch.where(loose, 0.4, 0.75)) | (chest_up < torch.where(loose, -0.3, 0.3))
        # the stance: the pelvis at the told height above the ground under it (a band either side; a slope out to 0.4 m off)
        covf = ((self.cov_kind > 0) & self.armed).float() if self.st.get('cover') else torch.zeros(n, device=dv)  # (behind cover: what is told is where to start)
        herr = ((qp[:, 1] - gpel - (H_WALK - H_DEEP * self.depth)).abs() - H_BAND - 0.04 * self._jog() - (0.04 if self.st.get('post') else COVER['h_free']) * covf).clamp_min(0)  # (stage 28 on: the crouch told behind cover is to be kept: cover5 stood at 0.92 m through a peek told 0.78)
        if self.st.get('gait'): herr = torch.where((self._gait()[0] > 0.5) & (qp[:, 1] - gpel > H_WALK - H_DEEP * self.depth), torch.zeros_like(herr), herr)
        if self.st.get('jog'):  # (the joggers' speed against the speed told, and the level up or down by it)
            jm = (self.cmd[:, 0] > JOG0 + 0.05) & ~fell
            self.jog_e += float((fwd / self.cmd[:, 0].clamp_min(0.1)).clamp(0, 1.2)[jm].sum()); self.jog_c += int(jm.sum())
            if self.jog_c > 2000000:
                self.jog_ratio = self.jog_e / self.jog_c
                if not self.hold: self.jog_level = min(1.0, self.jog_level + 0.1) if self.jog_ratio > (0.7 if self.st.get('run') else 0.8) else max(0.0, self.jog_level - 0.05) if self.jog_ratio < 0.6 else self.jog_level
                self.jog_e = 0.0; self.jog_c = 0
        # (asked to pick up: lower than told is as good, down to 0.25 m. At the deepest crouch told, the pelvis at 0.52 m, the shoulder is
        # still 0.69 m above an item on the ground with the trunk bent 60 degrees, the arm 0.66 m: walk26d stayed 24 cm short of every one)
        if self.st.get('pick'): herr = torch.where(pw & (qp[:, 1] - gpel > 0.25), (qp[:, 1] - gpel - (H_WALK - H_DEEP * self.depth) - H_BAND).clamp_min(0), herr)
        r_height = 0.5 * torch.exp(-herr ** 2 / 0.01) + (1 - herr / 0.4).clamp_min(0)
        r_pick = torch.zeros(n, device=dv); reach_free = torch.zeros(n, device=dv)
        if self.st.get('pick'):  # (asked: the stance, the upright chest, the level head free, the palm's distance a cost that ends when it is picked up)
            self._body_pts()
            d = (self._palm()[torch.arange(n, device=dv), (self.pick_hand > 0).long()] - self.pick_p).norm(dim=-1); self.pick_d = d
            ang_t = self._turn_left().norm(dim=-1) if self.st.get('hrot') else torch.zeros_like(d); self.pick_ang = ang_t  # (zero where no turn is asked)
            # (the trunk free only as far as the item is low (the crouch told with it): walk26e reached an item at 0.8-1.1 m by tilting the
            # body at it, the upper arm 21 degrees from hanging, and its other arm swung as far as the one asked, 55 degrees)
            fr = pk * self.pick_depth
            r_up = r_up * (1 - fr) + fr;  # (the stance's height stays: a low item comes with a crouch told, pick_depth)
            p_level = p_level * (1 - fr); p_arch = p_arch * (1 - fr); p_back = p_back * (1 - fr)
            # (walk26, at 2 a metre and 6 for the item: the palm 14 cm nearer in 38 minutes and no nearer in the next 20; three times that here,
            # and the pelvis free to move while asked: the fine speed term took 0.86 of its 1 at 0.2 m/s)
            r_fine = r_fine * (1 - pkw) + pkw  # (a point on the body: the speed told still counts)
            r_fine = r_fine * (1 - covf) + covf
            # (walk26b walked to the item and bent until the hand, hanging at its side, was near it, the arm never lifted: 16-56 cm short.
            # It is told to stand: the pelvis more than PICK_STAY from where it was when asked, over the ground, costs)
            # (walk32 on: the place it is to stay is where it has come to rest, under 0.15 m/s, the item carried along with it. Before,
            # where it was when asked: a walker asked at 0.8 m/s was 0.3 m past that before it could stop, and paid for it through
            # the whole request. The unarmed, asked at any moment, learned not to be moving: told 0.8 m/s, walk26f's went about
            # 0.4, walk28's 0.46, walk30's 0.16, and walk31's 0.18 with a third of the requests; the armed, never asked, 0.78)
            wt = self.pick & self.pick_wait; rest = wt & (self.qvel[:, [0, 2]].norm(dim=-1) < 0.15)
            if bool(rest.any()):
                dxz = torch.where(rest[:, None], qp[:, [0, 2]] - self.pick_x0, torch.zeros_like(self.pick_x0))
                pp = self.pick_p.clone(); pp[:, 0] += dxz[:, 0]; pp[:, 2] += dxz[:, 1]; self.pick_p = pp; self.pick_x0 = self.pick_x0 + dxz
            self.pick_wait = wt & ~rest
            moved = ((qp[:, [0, 2]] - self.pick_x0).norm(dim=-1) - PICK_STAY).clamp(0, 0.5) * (~self.pick_wait).float()
            # (reach1, stage 24 paid by the way covered: nothing picked up under 50 cm (the ground 0%, 15-50 cm 2%; walk32 74%, 95%), 50-110 cm
            # 62-80% (91-93%). With no cost for being off the point nothing hurries the crouch, and the crouch costs. The expert
            # that only grabs has no walking for the distance's cost to spoil, so it is scored as stages 19-22 were, from reach2 on)
            if self.st.get('near') and not self.st.get('grab'):
                prog = (self.pick_dprev - d).clamp(-0.1, 0.1) * (self.pick & self.pick_prev).float()
                r_pick = 20.0 * self.pick_got + REACH_PAY * prog - pk * (12.0 * moved * pkw + 3.0 * p_other * (~self.armed).float())
            else:  # (every stage but 23, from the three experts on)
                # (reach4: a request only ever costs, and nothing but being on the point ends the cost: the way there (4 a metre), the
                # approach (15 cm wide), a last pull narrower than the 6 cm it is picked up within (4 cm: the palm to settle at 2-3 cm,
                # not on the edge, where reach3's sat at 4-5 cm on the body and 7 on the ground), and 1 while it is outside that 6 cm)
                r_pick = 20.0 * self.pick_got - pk * (4.0 * d.clamp(max=1.0) + 1.5 * (1 - torch.exp(-(d / 0.15) ** 2)) + 1.5 * (1 - torch.exp(-(d / 0.04) ** 2)) + 1.0 * (d > self._rr()).float() + 12.0 * moved * pkw + 3.0 * p_other * (~self.armed).float())
                r_pick = r_pick - pk * (2.0 * ang_t.clamp(max=1.5) + 1.0 * (ang_t > self.turn_tol).float())  # (the hand's turn, where asked)
            # (holstering: the bore off the pelvis's down a cost, and the left arm away from hanging, as an unarmed walker's other arm)
            self.hol_ang = torch.acos((bore * -qrot(qp[:, 3:7], self.ey.expand(n, 3))).sum(-1).clamp(-1, 1)); hf = (self.pick & self.holst).float()
            r_pick = r_pick - hf * (2.0 * (self.hol_ang / 1.5).clamp(max=1.0) + 3.0 * p_other)
            self.pick_dprev = d; self.pick_prev = self.pick.clone()
            sh = self.xpos[:, [self.bid['uarmL'], self.bid['uarmR']]][torch.arange(n, device=dv), (self.pick_hand > 0).long()]
            r_pick = r_pick - pk * 10.0 * ((sh - self.pick_p).norm(dim=-1) - ARM_REACH).clamp(0, 0.6)
            if self.st.get('grab'):  # (the armed: the arm reaching only; a gun held is held against the body)
                ai = self._arm_inside(); self.arm_in = torch.where(self.armed, ai[:, 0] * (self.pick | self.draw).float() + ai[:, 1] * (self.pick & self.holst).float(), ai.sum(-1)); r_pick = r_pick - INSIDE * self.arm_in
            world = self.pick & ~self.pick_body  # (the tilt a reach may have, over what is free anyway: see the trunk's term)
            reach_free = torch.where(world, 0.09 + 0.9 * ((0.9 - (self.pick_p[:, 1] - gpel)) / 0.45).clamp(0, 1), torch.where(self.pick & (self.pick_anchor == 0), torch.full_like(d, 0.13), torch.zeros_like(d)))
            reach_free = torch.where(~self.pick, 1.0 * self.pick_grace.float() / 90, reach_free) - 0.3 * self.depth * world.float()
            r_pick = r_pick + 5.0 * self.draw_join - self.draw.float() * 4.0 * self.draw_gap.clamp(max=1.0) - (self.draw.float() * 1.5 * (1 - torch.exp(-(self.draw_gap / 0.15) ** 2)) if self.st.get('regrab') else 0.0)  # (the hand back to the gun after a reach: its distance a cost too, not the way covered: reach1's lesson)
            nk = self.bid['neck']; _, yq = self._heading(); iy = qconj(yq)
            eye = self.xpos[:, nk] + 0.19 * qrot(self.xquat[:, nk], self.ey.expand(n, 3))
            sp = torch.hypot(self.cmd[:, 0], self.cmd[:, 1]); mv = torch.stack([self.cmd[:, 1], torch.zeros_like(sp), -self.cmd[:, 0]], -1)
            aimed = self.armed & (self.ready if self.st.get('lookpath') else True); mv = torch.where((sp > 0.2)[:, None], mv, self.enz.expand(n, 3)); ld_ = math.tan(self.st.get('lookdown', 0.0)); mv = mv + ld_ * torch.stack([torch.zeros_like(sp), -torch.where(sp > 0.2, sp, torch.ones_like(sp)), torch.zeros_like(sp)], -1) * float(bool(self.st.get('lookpath')))  # (lookpath: a gun carried or at the low ready is told no aim: the head to the way it goes, as the unarmed's; run7's looked 4-6 degrees up over a chest 10-18 down, the unarmed 7-10 down)
            th = torch.where(pw[:, None], qrot(iy, self.pick_p - eye), torch.where(aimed[:, None], qrot(iy, self.aimw), mv))  # (in the heading frame)
            on = (pw | self.armed | ((sp > 0.2) & (self.still < 0.5))).float()
            ya = torch.atan2(th[:, 0], -th[:, 2]).clamp(-LOOK_YAW, LOOK_YAW); pi_ = torch.atan2(th[:, 1], torch.hypot(th[:, 0], th[:, 2]).clamp_min(1e-6)).clamp(-LOOK_PITCH, LOOK_PITCH)
            tw = qrot(yq, torch.stack([ya.sin() * pi_.cos(), pi_.sin(), -ya.cos() * pi_.cos()], -1))
            la = torch.acos((qrot(self.xquat[:, nk], self.enz.expand(n, 3)) * tw).sum(-1).clamp(-1, 1))
            r_pick = r_pick + LOOK * on * (0.7 * torch.exp(-la ** 2 / 0.09) + 0.3 * (1 - la / 1.5).clamp_min(0))
            r_pick = r_pick - self.st.get('looksharp', 0.0) * (self.armed & ~aimed & ~pw).float() * la.clamp(max=1.0)  # (run8: lookpath alone left the head 6 degrees up at a walk, 2 at a run, the bonus near flat within 10 degrees of its target: looksharp a cost per radian off, lookdown the target that far under the way told)
            self.look_deg = float((la * on).sum() / on.sum().clamp_min(1)) * 57.3
            if self.st.get('shoot'): r_pick = r_pick + UNARMED * (~self.armed).float()
            self.pick_got = torch.zeros(n, device=dv)
        # the lean: the chest's up, seen in the heading frame, tilted sideways as told (0: upright); a slope from 0.5 rad off and a width of 8 degrees
        cu = qrot(qconj(self._heading()[1]), qrot(self.xquat[:, self.bid['chest']], self.ey.expand(n, 3)))
        e_lean = ((torch.atan2(cu[:, 0], cu[:, 1]) - LEAN * self.lean).abs() - COVER['lean_free'] * covf).clamp_min(0)
        leans = bool(self.st.get('lean'))
        # (reach3, looked into: a low request was worth more unfinished than finished. The stance's height pays (1 + 3 x the crouch
        # told) times over, 6 a decision at the full crouch against 1.5 standing, and the crouch is told only while asked: a walker
        # down by an item on the ground, its palm 7 cm off, got 8.25 a decision, and 6.1 standing before and after: 2.1 a decision
        # more for as long as it did not pick up, some 380 over 3 s against the 20 for picking up. 8 misses in 10 never had the palm
        # inside the 6 cm. The same in walk33 (the ground 74% to 5%); walk32 picked up for the pistol it was handed. From reach4, in
        # the stage that only grabs: while asked and through the grace after, the height counts once)
        hk = torch.where(loose, torch.ones_like(self.depth), 1 + 3.0 * self.depth * float(leans))  # (every stage, from the three experts on: asked to reach, the height counts once)
        if self.st.get('cover'): hk = torch.where(covf > 0, torch.ones_like(self.depth), hk)
        r_lean = W['lean'] * (0.5 * (1 - e_lean / 0.5).clamp_min(0) + torch.exp(-e_lean ** 2 / 0.02)) * float(leans)
        fr_ = pk * self.pick_depth; r_lean = r_lean * (1 - fr_) + W['lean'] * 1.5 * float(leans) * fr_
        rew = (hk * W['height'] * r_height + r_lean + W['vel'] * r_vel + W['vel_fine'] * r_fine + W['turn'] * r_turn + W['alive'] + W['upright'] * r_up + W['clock'] * r_clock
               - W['slip'] * p_slip - W['clear'] * p_clear - W['smooth'] * p_smooth - W['limits'] * p_lim - W['energy'] * self.energy_k * (1 - (0.9 if leans else 0.6) * self.depth) * p_energy
               - W['head'] * p_head - W['angmom'] * p_angmom - W['support'] * p_support - W['level'] * p_level
               - W['legs'] * p_legs - W['pose'] * p_pose - W['twist'] * p_twist - W['arch'] * p_arch - p_back + r_gun + r_shot + r_pick)
        if self.st.get('run'):
            jf_ = self._jog(); rn = (self.cmd[:, 0] > JOG0).float()
            rew = rew + rn * RUN * (fwd.clamp_min(0) / self.cmd[:, 0].clamp_min(0.1)).clamp(max=1.0) + jf_ * (0.5 * W['energy'] * self.energy_k * p_energy + 0.7 * W['head'] * p_head + 0.5 * W['level'] * p_level)
        if not self.st.get('getup'):
            # (the trunk, every stage from the three experts on: the chest's tilt from upright past what is free costs TRUNK a radian.
            # Free: 10 degrees, 2.3 more a m/s told, a lean's and a crouch's own, a reach's (above), 14 more armed (an aim up or down))
            self.trunk_over = (torch.acos(chest_up) - (0.17 + 0.04 * torch.hypot(self.cmd[:, 0], self.cmd[:, 1]) + 0.42 * self.lean.abs() + 0.3 * self.depth + reach_free + 0.25 * self.armed.float())).clamp_min(0)
            self.hunch = self.trunk_over; rew = rew - TRUNK * self.trunk_over
        if self.st.get('upright'):
            ap = (torch.asin(self.aimw[:, 1].clamp(-1, 1)).abs() * self.armed.float() * self.ready.float() / 0.5).clamp(max=1)  # (how far the aim is up or down, 1 at 29 degrees)
            rew = rew + TRUNK * self.trunk_over
            self.trunk_over = (torch.acos(chest_up) - (0.17 + 0.04 * torch.hypot(self.cmd[:, 0], self.cmd[:, 1]) + 0.42 * self.lean.abs() + 0.3 * self.depth + reach_free + 0.25 * ap)).clamp_min(0)
            cp = torch.atan2(-cu_b[:, 2], cu_b[:, 1]); free_ = (1 - self.pick.float()) * (1 - covf)
            self.bend = (cp - tip).abs(); self.bend_over = (self.bend - 0.14 - 1.0 * self.depth - 0.3 * ap - 0.1 * self._jog()).clamp_min(0) * free_
            self.hunch = self.trunk_over; rew = rew - TRUNK * self.trunk_over - BEND * self.bend_over - TIP * (-tip - 0.05 - 0.5 * self.depth).clamp_min(0) * free_
        if self.st.get('brisk'):
            self.yaw_ema = self.yaw_ema + (w[:, 1] - self.yaw_ema) * (DT / 0.25); tn = self.cmd[:, 2]
            self.told_turn = (tn.abs() > 0.3) & (covf < 0.5) & (self.kind == 0)
            self.turn_share = (self.yaw_ema * tn.sign() / tn.abs().clamp_min(0.3)).clamp(-0.5, 1.0) * self.told_turn.float()
            rew = rew + TURN_W * self.turn_share
        if self.st.get('pain'):
            p_ = self._pain(down); self.pain_now = p_; rew = rew - self.st['pain'] * p_
        if self.st.get('gait'):
            g_ = self._gait()[0]; mvg = (self.still < 0.5).float(); nd = down.sum(-1)
            self.flight = (nd == 0).float()
            share = torch.where(self.cmd[:, 0] > JOG0, (fwd.clamp_min(0) / self.cmd[:, 0].clamp_min(0.1)).clamp(max=1.0), torch.ones_like(fwd))
            run_ = mvg * (g_ > 0.5).float(); _, fq, duty = self._gait()
            touch = (down > 0.5) & (self.down_prev < 0.5); self.td_t = self.td_t + 1  # (a foot coming down: how long since it last did, in the clock's strides)
            short = (0.85 - self.td_t * DT * fq[:, None]).clamp(0, 0.5) * touch.float()
            self.td_t = torch.where(touch, torch.zeros_like(self.td_t), self.td_t); self.down_prev = down.clone()
            self.fly_ema = self.fly_ema + (self.flight - self.fly_ema) * DT  # (over about a second)
            tgt = (1 - 2 * duty).clamp_min(0.05)
            rew = rew + run_ * (FLY * (self.fly_ema / tgt).clamp(max=1.0) - STEP_FAST * short.sum(-1))
            rew = rew - mvg * GAIT * torch.where(g_ > 0.5, (nd == 2).float(), self.flight) - 0.7 * (1 - share) * (hk * W['height'] * r_height + W['alive'] + W['upright'] * r_up + W['clock'] * r_clock)
        r_cover = torch.zeros(n, device=dv)
        if self.st.get('cover'):
            has = ((self.cov_kind > 0) & self.armed).float(); wf = self.want.float()
            r_cover = -has * ((1 - wf) * COVER['hide'] * self.cov_expo + wf * (COVER['peek'] * self.cov_expo + COVER['blocked'] * (~self.cov_clear).float() + COVER['far'] * self.cov_gap))
            if self.st.get('post'):
                kg = ((self.cov_since - POST['grace'][0]).float() / POST['grace'][1]).clamp(0, 1)
                r_cover = -has * ((1 - wf) * COVER['hide'] * kg * self.cov_expo + wf * (COVER['peek'] * self.cov_x + COVER['blocked'] * (~self.cov_clear).float() + COVER['far'] * self.cov_gap) + POST['through'] * self.cov_pen)
            rew = rew + r_cover; cl = self.cov_log; cl[:] = [x * 0.999 for x in cl]  # (the log's: about the last 1,000 decisions)
            cl[0] += float((has * (1 - wf) * self.cov_expo).sum()); cl[1] += float((has * (1 - wf)).sum()); cl[2] += float((has * wf * self.cov_expo).sum()); cl[3] += float((has * wf).sum()); cl[4] += float((has * wf * self.cov_clear.float()).sum())
        if getattr(self, 'debug', False):  # (for tools: each term as it enters the reward)
            self.dbg = dict(height=hk * W['height'] * r_height, lean=r_lean, vel=W['vel'] * r_vel, fine=W['vel_fine'] * r_fine, turn=W['turn'] * r_turn, upright=W['upright'] * r_up, clock=W['clock'] * r_clock,
                            slip=-W['slip'] * p_slip, clear=-W['clear'] * p_clear, smooth=-W['smooth'] * p_smooth, limits=-W['limits'] * p_lim, energy=-W['energy'] * self.energy_k * (1 - (0.9 if leans else 0.6) * self.depth) * p_energy,
                            head=-W['head'] * p_head, angmom=-W['angmom'] * p_angmom, support=-W['support'] * p_support, level=-W['level'] * p_level, legs=-W['legs'] * p_legs, pose=-W['pose'] * p_pose, twist=-W['twist'] * p_twist,
                            arch=-W['arch'] * p_arch, gun=r_gun + r_shot, pick=r_pick, cover=r_cover, total=rew, aim=r_aim, shoulder=r_shoulder, shot=r_shot, e_aim=e_aim, e_stock=e_stock, e_fore=e_fore, herr=herr,
                            brisk=TURN_W * self.turn_share if self.st.get('brisk') else torch.zeros_like(rew), trunk=-TRUNK * self.trunk_over if hasattr(self, 'trunk_over') else torch.zeros_like(rew))
        self.fresh.zero_()
        getup = bool(self.st.get('getup'))
        if getup:  # (the head and the pelvis up, the chest and the pelvis upright; standing: a bonus, more of it still; nothing while it is limp)
            pel_up = qrot(qp[:, 3:7], self.ey.expand(n, 3))[:, 1]
            stood = (head > 1.3) & (chest_up > 0.9) & (qp[:, 1] > 0.78)
            self.upt = torch.where(stood & (self.upt < 0), self.t.float() * DT, self.upt)
            # (standing: the hands not behind the hips, and at ease. getup3 stood with both hands together 0.2 m behind the
            # pelvis, through the torso, and its hips at their most torque half the time)
            # (the hips: a thigh no more than 45 degrees out to the side of the pelvis, nor 30 back. The hip is a ball free 125
            # degrees any way: getup3's thighs went 56 degrees out in the median get-up and past 110 in one of ten, the two
            # up to 178 apart (the splits), the body turning on them as on an axle)
            ipq = qconj(qp[:, 3:7]); p_hip = torch.zeros(n, device=dv)
            for sd_, sg_ in (('L', -1.0), ('R', 1.0)):
                tv = qrot(ipq, self.xpos[:, self.bid['shin' + sd_]] - self.xpos[:, self.bid['thigh' + sd_]]); tv = tv / tv.norm(dim=-1, keepdim=True).clamp_min(1e-6)
                p_hip = p_hip + (torch.asin((sg_ * tv[:, 0]).clamp(-1, 1)) - 0.79).clamp_min(0) ** 2 + (torch.asin(tv[:, 2].clamp(-1, 1)) - 0.52).clamp_min(0) ** 2
            # (a calmer rise: effort costs four times what it did, and the chest turning faster than 2.5 rad/s costs. getup7 rose
            # in 2 s with the trunk, hips and knees at their most torque half the time, the torso swung from level to upright in
            # 0.75 s after the hands left the floor)
            cw = ((self.xquat[:, self.bid['chest']] - self.cq_prev).norm(dim=-1) * 2 / DT) * (~self.fresh2).float(); self.cq_prev = self.xquat[:, self.bid['chest']].clone()
            hands_back = sum((qrot(ipq, self.xpos[:, self.bid[h]] - qp[:, 0:3])[:, 2] + 0.02).clamp(0, 0.3) for h in ('handL', 'handR'))
            r_front = torch.zeros(n, device=dv)
            if self.st.get('front'):
                front_up = qrot(self.xquat[:, self.bid['chest']], self.enz.expand(n, 3))[:, 1]
                lifted = ((qp[:, 1] - 0.2) / 0.25).clamp(0, 1) * (~stood).float()  # (lying or sitting the pelvis is at 0.1 m)
                knee = sum(torch.exp(-((self.xpos[:, self.bid['hand' + sd_]] - self.xpos[:, self.bid['shin' + sd_]]).norm(dim=-1) - 0.1).clamp_min(0) ** 2 / 0.01) for sd_ in 'LR')
                r_front = KNEE * self.tired * knee * ((qp[:, 1] - 0.3) / 0.2).clamp(0, 1) * (~stood).float() - FRONT * lifted * (front_up.clamp_min(0) + 2.0 * hands_back)
            rew = (r_front + 3.0 * (head / 1.5).clamp(0, 1) + 1.0 * (qp[:, 1] / self.h0).clamp(0, 1) + 0.5 * (1 + chest_up) / 2 + 0.5 * (1 + pel_up) / 2
                   + stood.float() * (2.0 + 1.5 * r_vel + 1.0 * r_height) - 2.0 * S['effort'] - 0.15 * (cw - 2.5).clamp(0, 6) ** 2 - W['smooth'] * p_smooth - W['limits'] * p_lim - W['twist'] * p_twist - W['legs'] * p_legs  # (the twist: without it getup1 stood with its upper arms turned round, the forearms pointing back)
                   - 0.0005 * (qv[:, 6:self.nvw] ** 2).sum(-1).clamp(max=2000.0)
                   - W['pose'] * p_pose - 6.0 * p_hip - self.tired * (TIRED_W * S['work'] + 2.0 * S['effort']) - stood.float() * (3.0 * hands_back + 1.5 * S['effort'])) * (self.settle <= 0).float() * 0.25
            down_now = ~stood; fell = torch.zeros_like(fell)
        rew = torch.where(fell, torch.full_like(rew, -W['fall']), rew)
        prog = self.zstart - qp[:, 2]  # (across the tile: forward is -z)
        # stuck: on a tile with something on it, under a tenth of the way told since the last check covered (no push meanwhile)
        stuck = torch.zeros_like(fell)
        if self.terrain and self.st.get('stuck'):
            chk = (self.t % STUCK_T == 0)
            want = self.ms['dcmd'] + torch.hypot(self.cmd[:, 0], self.cmd[:, 1]) * DT - self.dmark
            stuck = chk & (self.kind > 0) & (want > 1.0) & (prog - self.pmark < 0.1 * want) & (self.since_push > 120) & ~fell
            self.pmark = torch.where(chk, prog, self.pmark); self.dmark = torch.where(chk, self.ms['dcmd'] + torch.hypot(self.cmd[:, 0], self.cmd[:, 1]) * DT, self.dmark)
            rew = torch.where(stuck, torch.full_like(rew, -W['stuck']), rew)
        crossed = (prog >= 2 * START) if self.terrain else torch.zeros_like(fell)
        off = ((qp[:, 0] - self.T.origin[self.tile, 0]).abs() > HALF + 0.2) if self.terrain else torch.zeros_like(fell)
        if self.st.get('scen') and self.terrain: crossed = crossed & ~self.sc_on; off = torch.where(self.sc_on, (qp[:, 0] - self.T.origin[self.tile, 0]).abs() > 6.0, off)  # (the scripted keep to a box of their own)
        trunc = ((self.t >= (GETUP_LEN if getup else EP_LEN)) | crossed | off) & ~fell & ~stuck
        done = fell | trunc | stuck
        # ---- episode metrics
        ms = self.ms
        ms['ret'] += rew; ms['verr'] += ev.sqrt(); ms['werr'] += ew.sqrt(); ms['cot_w'] += S['work']; ms['cot_d'] += torch.hypot(fwd, side) * DT; ms['len'] += 1
        ms['effort'] += S['effort']; ms['ankle'] += S['ankle']; ms['head'] += p_head; ms['angmom'] += p_angmom
        ms['heel'] += (heel_down & (down > 0.5)).float().sum(-1); ms['stance'] += down.sum(-1)  # (of the time a foot's down, the share its heel is)
        ms['dcmd'] += torch.hypot(self.cmd[:, 0], self.cmd[:, 1]) * DT; ms['support'] += p_support
        ms['herr'] += herr; ms['depth'] += self.depth
        ms['aim'] += e_aim * armed; ms['legs'] += p_legs; ms['pose'] += p_pose + p_twist + p_arch; ms['stock'] += e_stock * rifle; ms['sight'] += e_sight * self.want.float()
        told = (self.lean.abs() > 0.2).float(); ms['lean'] += e_lean * told; ms['leant'] += told
        ms['shots'] += (fire & self.want).float(); ms['hits'] += hit.float(); ms['unasked'] += (pull & ~self.want).float(); ms['wanted'] += self.want.float()
        info = {'trunc': trunc, 'fell': fell, 'r_vel': r_vel.mean(), 'r_clock': r_clock.mean(), 'slip': p_slip.mean(), 'cot': cot.mean(), 'energy': p_energy.mean(),
                'head': p_head.mean(), 'angmom': p_angmom.mean(), 'support': p_support.mean(), 'level': p_level.mean(), 'lim': p_lim.mean(),
                'legs': p_legs.mean(), 'pose': p_pose.mean(), 'e_stock': e_stock, 'stuck': stuck, 'fire': fire, 'hit': hit, 'e_shot': e_shot, 'tlevel': self.tlevel[self.armed].mean() if self.armed.any() else torch.zeros((), device=dv)}
        if done.any():
            idx = done.nonzero().squeeze(-1)
            info['final_obs'] = self._observe(noise=False)
            L = ms['len'][idx]
            info['ep'] = dict(len=L, fell=(down_now if getup else fell)[idx].float(), upt=self.upt[idx], verr=ms['verr'][idx] / L, werr=ms['werr'][idx] / L, ret=ms['ret'][idx],
                              cot=ms['cot_w'][idx] / (self.mass * G * ms['cot_d'][idx].clamp_min(1e-3)), still=self.still[idx], vcmd=self.cmd[idx, 0],
                              effort=ms['effort'][idx] / L, ankle=ms['ankle'][idx] / L, heel=ms['heel'][idx] / ms['stance'][idx].clamp_min(1), head=ms['head'][idx] / L, angmom=ms['angmom'][idx] / L,
                              crossed=crossed[idx].float(), kind=self.kind[idx].float(), level=self.level[idx].float(), support=ms['support'][idx] / L, herr=ms['herr'][idx] / L, depth=ms['depth'][idx] / L,
                              stuck=stuck[idx].float(), armed=self.armed[idx].float(), pistol=self.pistol[idx].float(), aim=ms['aim'][idx] / L * 180 / math.pi, legs=ms['legs'][idx] / L, pose=ms['pose'][idx] / L, stock=ms['stock'][idx] / L * 100,
                              shots=ms['shots'][idx], hits=ms['hits'][idx], unasked=ms['unasked'][idx] / (L * DT), wanted=ms['wanted'][idx] * DT, sight=ms['sight'][idx] * DT, lean=ms['lean'][idx], leant=ms['leant'][idx])
            if self.terrain and not self.hold:  # (the curriculum: across (or far enough), a level up (from the top, anywhere); fallen or well short, a level down)
                pushed = fell[idx] & (self.since_push[idx] < 60)  # (fallen within 1 s of a push: the push's doing, not the terrain's)
                # (or, at the timeout, 70% of its commanded way covered: slow commands, back and sideways, can't cross in 20 s)
                covered = (self.t[idx] >= EP_LEN) & ~fell[idx] & (ms['dcmd'][idx] > 2.0) & (prog[idx] >= 0.7 * ms['dcmd'][idx])
                up = crossed[idx] | covered; dn = ((fell[idx] & ~pushed) | stuck[idx] | (prog[idx] < 0.5 * ms['dcmd'][idx]) & ~fell[idx] & ~self.had_push[idx]) & ~up
                lv = self.level[idx] + up.long() - dn.long()
                lv = torch.where(lv >= LEVELS, (self._rand(idx.numel()) * LEVELS).long(), lv).clamp(0, LEVELS - 1)
                self.level[idx] = torch.where(self.kind[idx] == 0, self.level[idx], lv)
            if getup and not self.hold: self.plevel[idx] = (self.plevel[idx] + torch.where(down_now[idx], -0.05, 0.05)).clamp(0, 1)  # (stood at the end: less lift next time)
            if self.st.get('push') and not self.hold:
                self.plevel[idx] = (self.plevel[idx] + torch.where(fell[idx], -0.1, 0.1)).clamp(0, 1)
            info['ep']['push'] = self.plevel[idx] * self.st.get('push', 0)
            self._reset(idx)
        # new commands now and then
        nc = (self.tcmd <= 0).nonzero().squeeze(-1)
        if nc.numel(): self._commands(nc)
        if self.st.get('push'): self._random_pushes()
        # new aims when due, or when the target has gone more than 80 degrees round from where the walker faces
        self.taim -= 1
        if self.st.get('sights'):  # (the seen aim's error drifts: unit variance, BLUR_T s)
            self.blur = self.blur * (1 - DT / BLUR_T) + (2 * DT / BLUR_T) ** 0.5 * (self._rand(n, 2) - 0.5) * 12 ** 0.5
        if self.st.get('shoot'):  # (the request dropped or made again every 1-4 s, the aim as it was: a target down, another up)
            self.asked += self.want.long(); self.twant -= 1
            flip = self.twant <= 0; was_want = self.want.clone()
            self.want = torch.where(flip, self.armed & (self._rand(n) < 0.7), self.want)
            self.twant = torch.where(flip, ((180 + 180 * self._rand(n)) if self.st.get('cover') else (50 + 150 * self._rand(n))).long(), self.twant)
            if self.st.get('post'):  # (behind cover: a shot asked and not, turn about, 1.5-6 s)
                hc = (self.cov_kind > 0) & self.armed
                self.want = torch.where(flip & hc, ~was_want, self.want); self.twant = torch.where(flip & hc, (90 + 270 * self._rand(n)).long(), self.twant)
                self.cov_since = torch.where(flip & hc, torch.zeros_like(self.cov_since), self.cov_since + 1)
            if self.st.get('cover'): self._cover_tell()
        if self.st.get('ready'):
            self.tready -= 1; fl = self.tready <= 0
            self.ready = torch.where(fl, self._rand(n) >= self.st['ready'], self.ready); self.tready = torch.where(fl, (120 + 240 * self._rand(n)).long(), self.tready)
            self.want = self.want & self.ready
        ah = self._aim_h()
        self._aims(((self.taim <= 0) | (self.armed & ~self.sc_on & (torch.atan2(ah[:, 0], -ah[:, 2]).abs() > 1.4))).nonzero().squeeze(-1))
        if self.st.get('ready'): self.want = self.want & self.ready  # (a new aim's request too)
        if self.st.get('brisk'):
            ld = self.led_on & self.armed & (self.cov_kind == 0) & ~self.sc_on & (self.kind == 0)
            yl = qrot(self._heading()[1], torch.stack([self.led.sin(), torch.zeros_like(self.led), -self.led.cos()], -1))
            if not self.hold: self.aimw = torch.where(ld[:, None], yl, self.aimw); self.want = self.want & ~ld
        if self.st.get('react') and not self.hold: self._react()
        if self.st.get('pick'):
            self._picks()
            # (never a shot asked for with a reach, or with the hand not yet back on the gun: reach7-11 were asked for both at once)
            self.want = self.want & ~(self.pick | self.hand_off | self.draw)
        if self.st.get('scen') and self.terrain: self._scenario()
        if self.terrain: self._steer()
        obs = self._observe()
        return obs, rew, done, info
