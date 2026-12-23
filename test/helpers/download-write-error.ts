import fs from 'node:fs';
import { downloadFixture } from './download-fixture.js';

const fixture = downloadFixture({}, process.argv[2]);
globalThis.fetch = async () => {
  // The destination becomes unwritable after setup without mocking fs streams.
  fs.mkdirSync(fixture.partPath);
  return new Response('abcdef');
};
try {
  const job = await fixture.run();
  process.stdout.write(JSON.stringify({ state: job.state, finalExists: fs.existsSync(fixture.finalPath) }));
} finally {
  fixture.cleanup();
}
