// In-process server: IMAGE_URL_RE is a security boundary with no override, so the image host can't
// be pointed at a loopback stub. Instead fetch is wrapped: image URLs go to a per-test handler,
// everything else to the SPARQL stub router.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { createServer } from '../src/server.js';
import { outputSchema } from '../src/tools/inspect_image.js';
import { clearSparqlCache } from '../src/sparql/client.js';
import { clearImageCache } from '../src/image/client.js';
import { MAX_IMAGE_BYTES } from '../src/config.js';
import { installFetchStub, bindings } from './stub-backend.js';
import { assertWireValid, makeJpeg, withClient, LIVE } from './helpers.js';
import {
  FRAGMENT_ROWS, MANUAL, IMAGE_SOURCE, uri, TYPE_TEXT, TYPE_IMAGE, IMAGE_URL, RKD_URL, imageMeta,
} from './source-fixtures.js';

const jpegResponse = (w = 650, h = 568, init = {}) => new Response(makeJpeg(w, h), {
  status: 200, headers: { 'content-type': 'image/jpeg' }, ...init,
});

let stub;
let imageCalls;
let imageHandler;
let client;
let fragRows;
let meta;
let smellSource;
let fragCalls;

async function connect() {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const server = createServer();
  await server.connect(st);
  client = new Client({ name: 'inspect-image-test', version: '0.0.0' });
  await client.connect(ct);
}

beforeEach(async () => {
  clearSparqlCache();
  clearImageCache();
  imageCalls = [];
  fragCalls = 0;
  fragRows = FRAGMENT_ROWS;
  meta = imageMeta(IMAGE_URL, RKD_URL);
  smellSource = null;
  imageHandler = async () => jpegResponse();
  stub = installFetchStub({
    source_meta: (q) => ({ body: q.includes('source/096b7995-234f-5a7a-bd30-4dc4add02486') ? bindings([]) : meta }),
    smell_source: () => ({ body: bindings(smellSource ? [{ source: uri(smellSource) }] : []) }),
    image_fragments: () => { fragCalls++; return { body: bindings(fragRows) }; },
  });
  const sparqlFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    // Anything that is not the SPARQL endpoint counts as an image fetch, third-party hosts included.
    if (!String(url).startsWith('https://data.odeuropa.eu/repositories/')) {
      imageCalls.push({ url: String(url), init });
      return imageHandler(url, init);
    }
    return sparqlFetch(url, init);
  };
  await connect();
});

afterEach(async () => {
  await client?.close();
  stub.restore();
  clearSparqlCache();
  clearImageCache();
});

const inspect = (args = {}) => client.callTool({ name: 'eokg_inspect_image', arguments: { id: IMAGE_SOURCE, ...args } });

test('percent boxes are 100 * px / dimensions rounded to 2 decimals, in score order', async () => {
  const res = await inspect({ min_score: 0 });
  assert.notEqual(res.isError, true, res.content?.[0]?.text);
  const s = assertWireValid(outputSchema, res.structuredContent);
  assert.equal(s.width, 650);
  assert.equal(s.height, 568);
  assert.equal(s.objects.length, 6);
  assert.deepEqual(s.objects[5].box_pct, { x: 21.23, y: 66.55, w: 15.69, h: 21.13 });
  assert.deepEqual(s.objects[5].box_px, { x: 138, y: 378, w: 102, h: 120 });
  assert.equal(s.objects[0].label, 'Lemon');
  assert.ok(s.objects.every((o) => o.origin === 'detector'));
  assert.equal(s.warnings, undefined);
  const text = res.content[1].text;
  assert.ok(text.includes('"Still life with fruit" by Pieter van den Bosch (1650/55XX), 650×568 px'));
  assert.ok(text.includes('- Lemon 0.95 (detector) — 48.15,78.35,13.54,9.86'));
  assert.equal(imageCalls.length, 1);
  assert.equal(imageCalls[0].init.redirect, 'error');
});

// Failure modes:
// - the record page or original image is dropped from the text the model reads;
// - a link line appears with `undefined` when the source has no record page;
// - the "for your own analysis" note is missing from the text channel, or it claims what the user does or does not see;
// - structured output omits url/original_image_url, or emits them empty;
// - the text result still invites embedding the image (no plain-link instruction).
test('links: record page, hosted image and original appear in text and structured output', async () => {
  const res = await inspect();
  const s = assertWireValid(outputSchema, res.structuredContent);
  assert.equal(s.url, 'https://rkd.nl/explore/images/56354');
  assert.equal(s.original_image_url, RKD_URL);
  const text = res.content[1].text;
  assert.ok(text.includes('Record: https://rkd.nl/explore/images/56354'));
  assert.ok(text.includes(`Image: ${IMAGE_URL}`));
  assert.ok(text.includes(`Original: ${RKD_URL}`));
  assert.ok(text.includes('for your own analysis'));
  assert.doesNotMatch(text, /user (does not|doesn't|cannot|can't|will not) see|user sees|returned to you only/i);
  assert.ok(text.includes('call eokg_view_image'));
  assert.ok(text.includes('never embed these links as Markdown images'));
});

test('links: a source without record page or original prints only the hosted image', async () => {
  meta = bindings([{ type: uri(TYPE_IMAGE), title: 'Untitled', image: IMAGE_URL }]);
  const res = await inspect();
  const s = assertWireValid(outputSchema, res.structuredContent);
  assert.equal(s.url, undefined);
  assert.equal(s.original_image_url, undefined);
  const text = res.content[1].text;
  assert.ok(!text.includes('Record:'));
  assert.ok(!text.includes('Original:'));
  assert.ok(text.includes(`Image: ${IMAGE_URL}`));
  assert.ok(!text.includes('undefined'));
});

test('content[0] is the image; structuredContent carries no image bytes', async () => {
  const res = await inspect();
  assert.equal(res.content[0].type, 'image');
  assert.equal(res.content[0].mimeType, 'image/jpeg');
  assert.equal(res.content[0].annotations, undefined); // an audience annotation could hide the tool-card thumbnail
  assert.deepEqual([...Buffer.from(res.content[0].data, 'base64').subarray(0, 2)], [0xFF, 0xD8]);
  assert.ok(JSON.stringify(res.structuredContent).length < 10000);
  assert.ok(!JSON.stringify(res.structuredContent).includes(res.content[0].data));
});

// Failure modes:
// - the description still says "may not render", which lets the model try an embed;
// - the Markdown-image prohibition or the pointer to eokg_view_image is missing from the description;
// - the description names no purpose for the picture, or claims what the user does or does not see.
test('the description forbids Markdown image embeds and points to eokg_view_image', async () => {
  const { tools } = await client.listTools();
  const d = tools.find((x) => x.name === 'eokg_inspect_image').description;
  assert.ok(d.includes('never embed an image URL as a Markdown image'));
  assert.ok(d.includes('call eokg_view_image'));
  assert.ok(!d.includes('may not render'));
  assert.ok(d.includes('for your own analysis'));
  assert.doesNotMatch(d, /user (does not|doesn't|cannot|can't|will not) see|user sees|returned to you only/i);
});

test('min_score 0.94 keeps the three top boxes and counts the rest as hidden', async () => {
  const res = await inspect({ min_score: 0.94 });
  const s = res.structuredContent;
  assert.deepEqual(s.objects.map((o) => o.label), ['Lemon', 'Peach', 'Grape']);
  assert.equal(s.hidden_below_min_score, 3);
  assert.ok(res.content[1].text.includes('3 lower-scoring detections hidden.'));
});

// Failure modes: the default is still 0.5 (0.6 box shown); the default is too high (0.75 box hidden);
// hidden_below_min_score ignores the default cut-off.
test('default min_score hides a 0.6 detector box and keeps a 0.75 one', async () => {
  fragRows = [...FRAGMENT_ROWS, { ...FRAGMENT_ROWS[0], score: '0.75' }, { ...FRAGMENT_ROWS[0], score: '0.6' }];
  const res = await inspect();
  const s = res.structuredContent;
  assert.equal(s.min_score, 0.7);
  assert.equal(s.hidden_below_min_score, 1);
  assert.equal(s.objects.filter((o) => o.score === 0.75).length, 1);
  assert.equal(s.objects.filter((o) => o.score === 0.6).length, 0);
});

test('origin: manual prints (manual) without a score; unbound provenance is unknown; twins dropped', async () => {
  const noProv = { ...FRAGMENT_ROWS[1] };
  delete noProv.prov;
  fragRows = [
    { ...FRAGMENT_ROWS[0], score: '1', prov: uri(MANUAL) },
    noProv,
    { ...FRAGMENT_ROWS[2], body: uri('http://www.wikidata.org/entity/Q13191') },
  ];
  const res = await inspect();
  const s = res.structuredContent;
  assert.deepEqual(s.objects.map((o) => o.origin), ['manual', 'unknown']);
  const text = res.content[1].text;
  assert.ok(text.includes('- Lemon (manual) — '));
  assert.ok(text.includes('- Peach 0.95 (unknown) — '));
});

test('an unknown id that is no smell either is "No source found", after the main query', async () => {
  meta = bindings([]);
  const res = await inspect();
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /No source found/);
  const labels = stub.router.calls.map((c) => c.label);
  assert.ok(labels.indexOf('source_meta') >= 0 && labels.indexOf('source_meta') < labels.indexOf('smell_source'));
  assert.equal(imageCalls.length, 0);
});

test('a smell id is followed to its image source with a warning in both channels', async () => {
  smellSource = IMAGE_SOURCE;
  const res = await inspect({ id: '096b7995-234f-5a7a-bd30-4dc4add02486' });
  assert.notEqual(res.isError, true, res.content?.[1]?.text);
  const s = assertWireValid(outputSchema, res.structuredContent);
  assert.equal(s.id, IMAGE_SOURCE);
  const w = '096b7995-234f-5a7a-bd30-4dc4add02486 is a smell id; showing its source 00721405-98be-5795-ac1d-3510448af60a.';
  assert.ok(s.warnings.includes(w));
  assert.ok(res.content[1].text.includes(w));
});

test('a text source is refused with zero image fetches', async () => {
  meta = bindings([{ type: uri(TYPE_TEXT), title: 'The Art of Perfumery' }]);
  const res = await inspect();
  assert.equal(res.isError, true);
  assert.ok(res.content[0].text.includes('not an image'));
  assert.equal(imageCalls.length, 0);
  assert.equal(fragCalls, 0);
});

test('a source whose only image is third-party is refused with zero image fetches', async () => {
  meta = imageMeta(RKD_URL);
  const res = await inspect();
  assert.equal(res.isError, true);
  assert.ok(res.content[0].text.includes('No locally hosted image'));
  assert.ok(res.content[0].text.includes(RKD_URL));
  assert.equal(imageCalls.length, 0);
});

test('a non-image content type is an error', async () => {
  imageHandler = async () => new Response('<html>oops</html>', { status: 200, headers: { 'content-type': 'text/html' } });
  const res = await inspect();
  assert.equal(res.isError, true);
  assert.ok(res.content[0].text.includes('text/html instead of an image'));
});

test('content-length above the limit is refused without reading the body', async () => {
  let pulled = false;
  imageHandler = async () => new Response(
    new ReadableStream({ pull() { pulled = true; } }, { highWaterMark: 0 }),
    { status: 200, headers: { 'content-type': 'image/jpeg', 'content-length': String(MAX_IMAGE_BYTES + 1) } },
  );
  const res = await inspect();
  assert.equal(res.isError, true);
  assert.ok(res.content[0].text.includes('over the 3.7 MB'));
  assert.ok(res.content[0].text.includes(`Open ${IMAGE_URL} in a browser`));
  assert.equal(pulled, false);
});

test('a chunked body over the limit (no content-length) is refused', async () => {
  imageHandler = async () => new Response(Buffer.concat([makeJpeg(650, 568), Buffer.alloc(MAX_IMAGE_BYTES)]), {
    status: 200, headers: { 'content-type': 'image/jpeg' },
  });
  const res = await inspect();
  assert.equal(res.isError, true);
  assert.ok(res.content[0].text.includes('over the 3.7 MB'));
});

test('a refused redirect / network failure reads as an unexpected redirect', async () => {
  imageHandler = async () => { throw new TypeError('fetch failed'); };
  const res = await inspect();
  assert.equal(res.isError, true);
  assert.ok(res.content[0].text.includes('unexpected redirect'));
});

// Vision sizing: a model bills ⌈w/28⌉ × ⌈h/28⌉ visual tokens and downscales past 4784 of them; past 20 images a
// request fails outright on any side over ~2000 px, so the server caps the long edge at 1988 (71 patches).
// Failure modes:
// - an oversized image is still sent at its native size (the request then fails on every later turn);
// - the delivered size fits but is needlessly small (a conservative bound passes a fit-only test, hence the +1 check);
// - the aspect ratio drifts, so percent boxes no longer land on the objects;
// - a small image is enlarged, or re-encoded when it already fits;
// - width/height/box_px switch to the delivered frame without saying so;
// - an oversized image that can't be decoded is sent anyway.
const realJpeg = (w, h) => sharp({ create: { width: w, height: h, channels: 3, background: '#a85' } }).jpeg().toBuffer();
const realResponse = async (w, h) => new Response(await realJpeg(w, h), { status: 200, headers: { 'content-type': 'image/jpeg' } });
const patches = (w, h) => Math.ceil(w / 28) * Math.ceil(h / 28);
const fitsVision = (w, h) => w <= 1988 && h <= 1988 && patches(w, h) <= 4784;
const delivered = async (res) => {
  const m = await sharp(Buffer.from(res.content[0].data, 'base64')).metadata();
  return { width: m.width, height: m.height, format: m.format };
};

test('a 2000×2326 image is downscaled to 1709×1988; reported size and boxes stay in the original frame', async () => {
  imageHandler = () => realResponse(2000, 2326);
  const res = await inspect({ min_score: 0 });
  assert.notEqual(res.isError, true, res.content?.[0]?.text);
  const s = assertWireValid(outputSchema, res.structuredContent);
  assert.deepEqual(await delivered(res), { width: 1709, height: 1988, format: 'jpeg' });
  assert.equal(res.content[0].mimeType, 'image/jpeg');
  assert.equal(s.width, 2000);
  assert.equal(s.height, 2326);
  assert.deepEqual(s.objects.find((o) => o.box_px.x === 138).box_pct, { x: 6.9, y: 16.25, w: 5.1, h: 5.16 });
  assert.equal(s.byte_size, Buffer.from(res.content[0].data, 'base64').length);
  const w = 'The picture was downscaled from 2000×2326 to 1709×1988 px';
  assert.ok(s.warnings.some((x) => x.startsWith(w) && x.includes('Percent boxes stay valid') && x.includes('refer to the 2000×2326 original')));
  assert.ok(res.content[1].text.includes(`⚠ ${w}`));
  assert.ok(!res.content[1].text.includes('may downscale'));
});

test('every oversized shape arrives at the largest size that fits, at its own aspect', async () => {
  for (const [W, H] of [[2000, 2326], [4000, 1000], [1000, 4000], [3000, 3000], [1960, 1932]]) {
    clearImageCache();
    imageHandler = () => realResponse(W, H);
    const res = await inspect();
    const { width: w, height: h } = await delivered(res);
    const where = `${W}×${H} → ${w}×${h}`;
    assert.ok(fitsVision(w, h), where);
    assert.ok(w <= W && h <= H, where);
    assert.ok(Math.abs(w - (W * Math.max(w, h)) / Math.max(W, H)) <= 1, where);
    assert.ok(Math.abs(h - (H * Math.max(w, h)) / Math.max(W, H)) <= 1, where);
    // One pixel more on the long edge, short edge at the same aspect, no longer fits.
    const L = Math.max(w, h) + 1;
    const S = Math.max(1, Math.round((L * Math.min(W, H)) / Math.max(W, H)));
    assert.ok(!fitsVision(L, S), `${where}: ${L}×${S} would fit too`);
  }
});

test('an image that already fits is sent byte for byte, without a warning', async () => {
  const bytes = await realJpeg(1960, 1904); // 70 × 68 = 4760 patches
  imageHandler = async () => new Response(bytes, { status: 200, headers: { 'content-type': 'image/jpeg' } });
  const res = await inspect();
  assert.ok(Buffer.from(res.content[0].data, 'base64').equals(bytes));
  assert.equal(res.structuredContent.warnings, undefined);
});

test('an oversized image that cannot be decoded is refused, not sent at full size', async () => {
  imageHandler = async () => jpegResponse(2000, 2326); // header only, no pixel data
  const res = await inspect();
  assert.equal(res.isError, true);
  assert.equal(res.content.some((c) => c.type === 'image'), false);
  assert.ok(res.content[0].text.includes('2000×2326 px, over what a vision model accepts'));
  assert.ok(res.content[0].text.includes('Open image_url in a browser'));
});

test('boxes past the image edge warn and are clamped to 100%', async () => {
  imageHandler = async () => jpegResponse(300, 300);
  const res = await inspect({ min_score: 0 });
  const s = res.structuredContent;
  assert.ok(s.warnings.some((w) => w.includes('extend past the image edge')));
  assert.ok(s.objects.every((o) => Object.values(o.box_pct).every((n) => n >= 0 && n <= 100)));
});

test('unreadable dimensions: pixel boxes only, with a warning', async () => {
  imageHandler = async () => new Response(Buffer.from('not a jpeg at all'), { status: 200, headers: { 'content-type': 'image/jpeg' } });
  const res = await inspect();
  const s = res.structuredContent;
  assert.equal(s.width, undefined);
  assert.equal(s.objects[0].box_pct, undefined);
  assert.ok(s.warnings.some((w) => w.includes('boxes are given in pixels only')));
});

test('box labels are looked up in both vocabularies that boxes use, each inside its named graph', async () => {
  await inspect();
  const q = stub.router.calls.find((c) => c.label === 'image_fragments').query;
  // A label outside these graphs leaves the bare concept number; an ungraphed lookup picks up sameAs twin labels.
  // Separate OPTIONALs: a concept is in one vocabulary only, so one block over both graphs would match nothing.
  assert.match(q, /OPTIONAL \{ GRAPH <http:\/\/data\.odeuropa\.eu\/vocabulary\/olfactory-objects> \{ \?body skos:prefLabel [^}]*\} \}/);
  assert.match(q, /OPTIONAL \{ GRAPH <http:\/\/data\.odeuropa\.eu\/vocabulary\/olfactory-gestures> \{ \?body skos:prefLabel [^}]*\} \}/);
});

test('live: a gesture box carries the gesture label, not the concept number', { skip: !LIVE }, async () => {
  stub.restore();
  await withClient('inspect-image-gesture-live', async (c) => {
    const res = await c.callTool({ name: 'eokg_inspect_image', arguments: { id: '00aef985-f9ef-5a00-a48c-1e02de16e90d' } });
    assert.notEqual(res.isError, true, res.content?.[1]?.text ?? res.content?.[0]?.text);
    const s = assertWireValid(outputSchema, res.structuredContent);
    const box = s.objects.find((o) => o.concept_id.endsWith('/olfactory-gestures/2'));
    assert.equal(box?.label, "Holding one's nose");
    assert.equal(box?.origin, 'manual');
  });
});

test('live: the RKD still life', { skip: !LIVE }, async () => {
  stub.restore();
  await withClient('inspect-image-live', async (c) => {
    const res = await c.callTool({ name: 'eokg_inspect_image', arguments: { id: IMAGE_SOURCE, min_score: 0 } });
    assert.notEqual(res.isError, true, res.content?.[1]?.text ?? res.content?.[0]?.text);
    const s = assertWireValid(outputSchema, res.structuredContent);
    assert.equal(s.width, 650);
    assert.equal(s.height, 568);
    assert.equal(s.objects.length, 6);
    const labels = s.objects.map((o) => o.label);
    assert.ok(labels.includes('Lemon') && labels.includes('Peach'));
    assert.ok(s.objects.every((o) => o.origin === 'detector'));
    const bytes = Buffer.from(res.content[0].data, 'base64');
    assert.deepEqual([...bytes.subarray(0, 2)], [0xFF, 0xD8]);
  });
});
