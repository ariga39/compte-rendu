import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Adapter, Builder } from '@sveltejs/kit';
import adapterCloudflare from '@sveltejs/adapter-cloudflare';
import { sveltekit } from '@sveltejs/kit/vite';
import { mdsvex } from 'mdsvex';
import rehypeSlug from 'rehype-slug';
import type { Plugin } from 'vite';
import { defineConfig } from 'vite-plus';

const stripCarbonRemoteFontFaces = (): Plugin => ({
  name: 'strip-carbon-remote-font-faces',
  enforce: 'pre',
  load(id) {
    const [file] = id.split('?');
    if (!file.includes('carbon-components-svelte/css/') || !file.endsWith('.css')) return null;
    return readFileSync(file, 'utf8').replace(/@font-face\s*\{[^}]*\}/g, '');
  },
});

const nodeHooks = fileURLToPath(new URL('./src/hooks.node.server.ts', import.meta.url));
const nodeBuild = process.env.COMPTE_RENDU_DASHBOARD_TARGET === 'node';
const gitCommitSha = () => execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const commitSha = nodeBuild ? process.env.COMMIT_SHA?.trim() || gitCommitSha() : gitCommitSha();

export default defineConfig(async () => {
  let adapter: Adapter;
  if (nodeBuild) {
    const { default: adapterNode } = await import('@sveltejs/adapter-node');
    adapter = adapterNode();
  } else {
    const cloudflareAdapter = adapterCloudflare({
      config: 'wrangler.build.jsonc',
      platformProxy: { configPath: 'wrangler.build.jsonc' },
    });
    adapter = {
      ...cloudflareAdapter,
      async adapt(builder: Builder) {
        // Browser interaction fixtures use SvelteKit's generated client shell.
        // It is outside the deployed assets; workerd tests exercise real SSR.
        await builder.generateFallback('.svelte-kit/client-shell.html');
        await cloudflareAdapter.adapt(builder);
      },
    };
  }

  return {
    define: { __COMMIT_SHA__: JSON.stringify(commitSha) },
    plugins: [
      stripCarbonRemoteFontFaces(),
      ...(await sveltekit({
        adapter,
        ...(nodeBuild ? { files: { hooks: { server: nodeHooks } } } : {}),
        prerender: { entries: [] },
        extensions: ['.svelte', '.md'],
        preprocess: [mdsvex({ extensions: ['.md'], rehypePlugins: [rehypeSlug] })],
      })),
    ],
  };
});
