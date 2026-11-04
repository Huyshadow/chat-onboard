// Vite's `?worker&url` import: the URL of the separately bundled worker, as a string.
declare module '*?worker&url' {
  const url: string;
  export default url;
}
