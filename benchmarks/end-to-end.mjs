import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { availableParallelism, platform, arch } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs, promisify } from 'node:util';

const { values } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://127.0.0.1:3000' },
    samples: { type: 'string', default: '20' },
    concurrency: { type: 'string', default: '4' },
    workers: { type: 'string', default: '1' },
    'poll-ms': { type: 'string', default: '300' },
    'compose-project': { type: 'string' },
    output: { type: 'string' },
  },
});

function positiveInteger(value, name) {
  const count = Number(value);
  if (!Number.isSafeInteger(count) || count < 1) throw new Error(`Invalid ${name}`);
  return count;
}

const samples = positiveInteger(values.samples, 'samples');
const concurrency = positiveInteger(values.concurrency, 'concurrency');
const workers = positiveInteger(values.workers, 'workers');
const pollMs = positiveInteger(values['poll-ms'], 'poll-ms');

async function call(path, { method = 'GET', body, token, expect = 200 } = {}) {
  const response = await fetch(new URL(path, values.url), {
    method,
    headers: {
      ...(body && { 'content-type': 'application/json' }),
      ...(token && { authorization: `Bearer ${token}` }),
    },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(6000),
  });
  if (response.status !== expect)
    throw new Error(`${method} ${path} returned HTTP ${response.status}`);
  return response.json();
}

await call('/ready');
const credentials = { email: `benchmark-${randomUUID()}@example.com`, password: randomUUID() };
await call('/api/v1/auth/register', { method: 'POST', body: credentials, expect: 201 });
const { accessToken: token } = await call('/api/v1/auth/login', {
  method: 'POST',
  body: credentials,
});

const texts = [
  'The campus library opens at nine.',
  'I disagree with this decision. The sample size is small and the rubric is ambiguous.',
  'The seminar is open to all students. '.repeat(10),
  'Please send the updated notes and confirm the revised deadline. '.repeat(14),
];

let next = 0;
let model;
let revision;
const submissionTimes = [];
const completionTimes = [];
const statusReadTimes = [];
const storedProcessingTimes = [];
const inferenceTimes = [];
const jobIds = new Set();
const since = new Date(Date.now() - 1000).toISOString();
const started = performance.now();

async function workload() {
  while (next < samples) {
    const index = next++;
    const before = performance.now();
    const { id } = await call('/api/v1/moderations', {
      method: 'POST',
      token,
      body: { text: texts[index % texts.length] },
      expect: 202,
    });
    submissionTimes.push(performance.now() - before);
    jobIds.add(id);
    const deadline = performance.now() + 60_000;
    while (performance.now() < deadline) {
      const readStarted = performance.now();
      const job = await call(`/api/v1/moderations/${id}`, { token });
      statusReadTimes.push(performance.now() - readStarted);
      if (job.status === 'FAILED') throw new Error('Moderation failed during the benchmark');
      if (job.status === 'COMPLETED') {
        completionTimes.push(performance.now() - before);
        storedProcessingTimes.push(Date.parse(job.completedAt) - Date.parse(job.createdAt));
        inferenceTimes.push(job.result.processingTimeMs);
        const observed = job.result.model;
        model ??= observed.name;
        revision ??= observed.revision;
        if (model !== observed.name || revision !== observed.revision) {
          throw new Error('Benchmark workers reported different models');
        }
        break;
      }
      await sleep(pollMs);
    }
    if (performance.now() >= deadline) throw new Error('Timed out waiting for moderation');
  }
}

await Promise.all(Array.from({ length: Math.min(concurrency, samples) }, workload));
const durationSeconds = (performance.now() - started) / 1000;
const rounded = (value) => Number(value.toFixed(3));

function summarize(observations) {
  const sorted = observations.toSorted((a, b) => a - b);
  const percentile = (q) => rounded(sorted[Math.ceil(sorted.length * q) - 1]);
  return {
    mean: rounded(sorted.reduce((sum, value) => sum + value, 0) / sorted.length),
    p50: percentile(0.5),
    p95: percentile(0.95),
    p99: sorted.length >= 100 ? percentile(0.99) : null,
  };
}

async function dispatchTimings(project) {
  const { stdout } = await promisify(execFile)(
    'docker',
    [
      'compose',
      '-p',
      project,
      'logs',
      '--no-color',
      '--no-log-prefix',
      '--since',
      since,
      'api',
      'worker',
    ],
    { maxBuffer: 8 * 1024 * 1024 },
  );
  const published = new Map();
  const received = new Map();
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('{')) continue;
    const record = JSON.parse(line);
    if (!jobIds.has(record.jobId)) continue;
    const timestamp =
      record.msg === 'outbox_publish_confirmed' ? record.publishStartedAtMs : record.receivedAtMs;
    if (!Number.isSafeInteger(timestamp)) continue;
    const target = record.msg === 'outbox_publish_confirmed' ? published : received;
    target.set(record.jobId, Math.min(timestamp, target.get(record.jobId) ?? timestamp));
  }
  const observations = [...jobIds].map((id) => received.get(id) - published.get(id));
  if (observations.some((duration) => !Number.isFinite(duration) || duration < 0)) {
    throw new Error('Missing or inconsistent dispatch timestamps in Compose logs');
  }
  return summarize(observations);
}

const queueDispatchMs = values['compose-project']
  ? await dispatchTimings(values['compose-project'])
  : undefined;

const report =
  JSON.stringify(
    {
      environment: {
        os: platform(),
        architecture: arch(),
        logicalCpus: availableParallelism(),
        node: process.version,
      },
      model,
      revision,
      samples,
      concurrency,
      workers,
      pollMs,
      submissionMs: summarize(submissionTimes),
      statusReadSamples: statusReadTimes.length,
      statusReadMs: summarize(statusReadTimes),
      completionMs: summarize(completionTimes),
      storedProcessingMs: summarize(storedProcessingTimes),
      inferenceMs: summarize(inferenceTimes),
      queueDispatchMs,
      throughputPerSecond: rounded(samples / durationSeconds),
    },
    null,
    2,
  ) + '\n';
if (values.output) await writeFile(values.output, report);
else process.stdout.write(report);
