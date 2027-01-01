import { chmod, mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { readPublicationRecord, storePublicationRecord } from '../apps/core/src/publication-record';
import { createFileEvidenceBucket } from '../apps/standalone/src/evidence';

const temporaryRoot = async () => {
  const parent = await mkdtemp(join(tmpdir(), 'compte-rendu-standalone-evidence-'));
  onTestFinished(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, 'bucket');
  return { parent, root };
};

const identity = { runId: 'run-1', jobId: 'runner-job-1', attempt: 1 };

const publicationRecord = (
  decision: 'approve' | 'request_changes',
  markdown: string,
  recordIdentity = identity,
) => ({
  version: 2 as const,
  ...recordIdentity,
  result: { version: 2 as const, decision, markdown },
});

describe('standalone file evidence bucket', () => {
  it('round-trips string and binary objects under private opaque flat files', async () => {
    const { parent, root } = await temporaryRoot();
    const bucket = createFileEvidenceBucket(root);
    expect((await stat(root)).mode & 0o777).toBe(0o700);

    const key = 'reviews/run/../../diagnostics/☃.json';
    const binary = Uint8Array.from({ length: 256 }, (_, index) => index);
    await bucket.put('text', 'héllo\n');
    await bucket.put(key, binary.buffer);

    const text = await bucket.get!('text');
    expect(text?.size).toBe(new TextEncoder().encode('héllo\n').byteLength);
    expect(new TextDecoder().decode(await text!.arrayBuffer())).toBe('héllo\n');

    const object = await bucket.get!(key);
    expect(object?.size).toBe(256);
    expect(new Uint8Array(await object!.arrayBuffer())).toEqual(binary);
    await expect(bucket.get!('absent')).resolves.toBeNull();

    await bucket.put('text', 'replacement');
    expect(new TextDecoder().decode(await (await bucket.get!('text'))!.arrayBuffer())).toBe(
      'replacement',
    );

    const entries = await readdir(root, { withFileTypes: true });
    expect(entries).toHaveLength(2);
    expect(entries.every((entry) => entry.isFile())).toBe(true);
    for (const entry of entries) {
      expect(entry.name).toMatch(/^[0-9a-f]{64}$/);
      expect((await stat(join(root, entry.name))).mode & 0o777).toBe(0o600);
    }
    expect(await readdir(parent)).toEqual(['bucket']);
  });

  it('creates conditionally once and returns null for an existing object', async () => {
    const { root } = await temporaryRoot();
    const bucket = createFileEvidenceBucket(root);
    const first = await bucket.put('key', 'first', {
      onlyIf: { etagDoesNotMatch: '*' },
    });
    expect(first).not.toBeNull();
    await expect(
      bucket.put('key', 'second', { onlyIf: { etagDoesNotMatch: '*' } }),
    ).resolves.toBeNull();
    expect(new TextDecoder().decode(await (await bucket.get!('key'))!.arrayBuffer())).toBe('first');
    expect(await readdir(root)).toHaveLength(1);
  });

  it('accepts an existing private root directory', async () => {
    const { root } = await temporaryRoot();
    await mkdir(root, { mode: 0o700 });
    await chmod(root, 0o700);
    const bucket = createFileEvidenceBucket(root);
    await bucket.put('key', 'value');
    expect((await stat(root)).mode & 0o777).toBe(0o700);
  });

  it('rejects a pre-existing non-private root without changing its permissions', async () => {
    const { root } = await temporaryRoot();
    await mkdir(root, { mode: 0o755 });
    await chmod(root, 0o755);
    expect(() => createFileEvidenceBucket(root)).toThrow(/private/i);
    expect((await stat(root)).mode & 0o777).toBe(0o755);
  });

  it('converges concurrent publication records and preserves the winner across restart', async () => {
    const { root } = await temporaryRoot();
    const approve = publicationRecord('approve', 'No defects found.');
    const requestChanges = publicationRecord('request_changes', 'Please fix the defect.');
    const bucket = createFileEvidenceBucket(root);
    const outcomes = await Promise.all([
      storePublicationRecord(bucket, approve),
      storePublicationRecord(bucket, requestChanges),
    ]);
    const persisted = outcomes.find((outcome) => outcome.kind === 'persisted');
    const existing = outcomes.find((outcome) => outcome.kind === 'existing');
    if (persisted?.kind !== 'persisted' || existing?.kind !== 'existing') {
      throw new Error('expected one persisted and one existing publication record');
    }
    expect(existing.record).toEqual(persisted.record);
    const winner = persisted.record;
    expect([approve, requestChanges]).toContainEqual(winner);
    expect(await readdir(root)).toHaveLength(1);

    const restarted = createFileEvidenceBucket(root);
    await expect(readPublicationRecord(restarted, identity)).resolves.toEqual({
      kind: 'valid',
      record: winner,
    });
    const loser = winner.result.decision === 'approve' ? requestChanges : approve;
    await expect(storePublicationRecord(restarted, loser)).resolves.toEqual({
      kind: 'existing',
      record: winner,
    });
    await expect(readPublicationRecord(restarted, identity)).resolves.toEqual({
      kind: 'valid',
      record: winner,
    });
  });

  it('cleans up a temporary file when an atomic replacement fails', async () => {
    const { root } = await temporaryRoot();
    const bucket = createFileEvidenceBucket(root);
    await bucket.put('key', 'first');
    const [fileName] = await readdir(root);
    if (fileName === undefined) throw new Error('expected a stored object');
    await rm(join(root, fileName));
    await mkdir(join(root, fileName));
    await expect(bucket.put('key', 'second')).rejects.toThrow();
    expect(await readdir(root)).toEqual([fileName]);
  });

  it('reports publication writing failures as unavailable and recovers on retry', async () => {
    const { root } = await temporaryRoot();
    const record = publicationRecord('approve', 'No defects found.');
    const bucket = createFileEvidenceBucket(root);
    await rm(root, { recursive: true });
    await writeFile(root, 'not a directory');
    await expect(storePublicationRecord(bucket, record)).resolves.toEqual({
      kind: 'unavailable',
    });

    await rm(root, { force: true });
    const restarted = createFileEvidenceBucket(root);
    await expect(readPublicationRecord(restarted, identity)).resolves.toEqual({
      kind: 'absent',
    });
    await expect(storePublicationRecord(restarted, record)).resolves.toEqual({
      kind: 'persisted',
      record,
    });
    expect(await readdir(root)).toHaveLength(1);
  });
});
