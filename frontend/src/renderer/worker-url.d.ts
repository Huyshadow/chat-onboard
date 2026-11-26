// Vite's `?worker&url` import: the URL of the separately bundled worker, as a string.
declare module '*?worker&url' {
  const url: string;
  export default url;
}

// Vite's `?url&no-inline` import: the URL of an asset emitted as its own file (never a data: URL).
declare module '*?url&no-inline' {
  const url: string;
  export default url;
}
