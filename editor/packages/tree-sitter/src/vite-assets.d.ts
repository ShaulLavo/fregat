declare module '*.scm?raw' {
  const source: string
  export default source
}

declare module '*.ts?raw' {
  const source: string
  export default source
}

declare module '*.css'

declare module '*.wasm?url' {
  const url: string
  export default url
}
