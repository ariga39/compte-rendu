<script lang="ts">
  import Help from '#lib/content/help.md';
  import type { PageProps } from './$types';
  let { data }: PageProps = $props();
</script>

<article class="help">
  {#if data.readOnly}
    <h1>Help</h1>
    <p>This read-only dashboard is restricted to authorized readers. Overview shows active reviews. History includes completed and superseded reviews.</p>
    <p>Open a job to see the reviewed revision, model usage and outcome. The pull request link requires access to the internal repository.</p>
    <p>Reviews use the deployment default models. Push a new commit to update an open pull request.</p>
  {:else}
    <Help />
  {/if}
</article>

<style>
  .help {
    max-width: 65ch;
    margin: 0 auto;
    color: #f4f4f4;
  }
  .help :global(h1) {
    font-size: 1.75rem;
    font-weight: 600;
    line-height: 1.3;
    margin: 0 0 24px;
  }
  .help :global(h2) {
    font-size: 1.25rem;
    font-weight: 600;
    line-height: 1.3;
    margin: 40px 0 16px;
    scroll-margin-top: 4rem;
  }
  .help :global(p) {
    margin: 0 0 16px;
    line-height: 1.6;
    color: #c6c6c6;
    overflow-wrap: anywhere;
  }
  .help :global(ul),
  .help :global(ol) {
    margin: 0 0 16px;
    padding-left: 24px;
    line-height: 1.6;
    color: #c6c6c6;
  }
  .help :global(ul) {
    list-style: disc;
  }
  .help :global(ol) {
    list-style: decimal;
  }
  .help :global(li) {
    margin: 0 0 8px;
    line-height: 1.6;
    overflow-wrap: anywhere;
  }
  .help :global(li > ul),
  .help :global(li > ol) {
    margin-top: 8px;
  }
  .help :global(a) {
    color: #78a9ff;
  }
  .help :global(strong) {
    color: #f4f4f4;
  }
  .help :global(code) {
    background: #262626;
    padding: 1px 4px;
  }
  .help :global(pre) {
    background: #262626;
    padding: 16px;
    overflow-x: auto;
    line-height: 1.6;
  }
  .help :global(pre code) {
    background: none;
    padding: 0;
  }
</style>
