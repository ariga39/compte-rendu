declare const __COMMIT_SHA__: string;

declare module '*.md' {
  import type { Component } from 'svelte';

  const component: Component;
  export default component;
}

// SvelteKit 3 exposes the runtime alias but declares the flag under $app/env.
declare module '$app/environment' {
  export { building } from '$app/env';
}
