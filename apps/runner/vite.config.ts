import { defineConfig } from 'vite-plus';

export default defineConfig({
  build: {
    lib: {
      entry: {
        runner: 'src/server.ts',
        'job-worker': 'src/job-worker-main.ts',
      },
      formats: ['es'],
      fileName: (_format, entryName) => `${entryName}.js`,
    },
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: true,
    rollupOptions: {
      external: [/^node:/],
      output: { entryFileNames: '[name].js' },
    },
  },
});
