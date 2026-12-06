// What changes after it's made, marked where it's made, so whatever uploads it knows to keep it where it can be rewritten
// (three: an attribute's usage hint; another renderer: a buffer or texture it updates in place rather than rebuilds).
//   attr(a)  a vertex or instance attribute rewritten every frame or so (DynamicDrawUsage)
//   tex(t)   a texture repainted after it's made (a canvas: screens, labels, targets' holes): t.userData.dynamic
export const Dyn = {
  attr<A extends THREE.BufferAttribute>(a: A): A { a.setUsage(THREE.DynamicDrawUsage); return a; },
  tex<X extends THREE.Texture>(t: X): X { t.userData.dynamic = true; return t; },
};
