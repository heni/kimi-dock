// Raw imports of bundled resources (the tooling skill document is compiled
// into the main bundle this way, so dev and packaged builds behave alike).
declare module '*?raw' {
  const content: string
  export default content
}
