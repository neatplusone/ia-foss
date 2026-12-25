// The package ships this entry's types (`built/types/js/butterchurn.d.ts`) but its `exports` map
// lists `types` after `import`, so TypeScript never finds them. It is the same class as the default
// entry, built with the Milkdrop visualizer bundled in.
declare module 'webamp/butterchurn' {
  export { default } from 'webamp';
}
