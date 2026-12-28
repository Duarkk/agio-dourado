const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const lameCode = fs.readFileSync(require.resolve('lamejs/lame.min.js'), 'utf8');
const sandbox = { window: {}, console };
vm.createContext(sandbox);
vm.runInContext(lameCode, sandbox);
const lamejs = sandbox.lamejs || sandbox.window.lamejs;

const AUDIO_DIR = path.join(__dirname, '..', 'public', 'audio');
fs.mkdirSync(AUDIO_DIR, { recursive: true });

const SAMPLE_RATE = 44100;

function writeMp3(filename, floatSamples) {
  const Mp3Encoder = lamejs.Mp3Encoder || (lamejs.default && lamejs.default.Mp3Encoder);
  const encoder = new Mp3Encoder(1, SAMPLE_RATE, 128);
  const int16 = new Int16Array(floatSamples.length);

  for (let i = 0; i < floatSamples.length; i++) {
    const s = Math.max(-1, Math.min(1, floatSamples[i]));
    int16[i] = s < 0 ? s * 32768 : s * 32767;
  }

  const chunkSize = 1152;
  const mp3Buffers = [];
  for (let i = 0; i < int16.length; i += chunkSize) {
    const slice = int16.subarray(i, i + chunkSize);
    const buf = encoder.encodeBuffer(slice);
    if (buf.length > 0) mp3Buffers.push(Buffer.from(buf));
  }
  const endBuf = encoder.flush();
  if (endBuf.length > 0) mp3Buffers.push(Buffer.from(endBuf));

  const outPath = path.join(AUDIO_DIR, filename);
  fs.writeFileSync(outPath, Buffer.concat(mp3Buffers));
  console.log(`Gerado: ${filename} (${(fs.statSync(outPath).size / 1024).toFixed(1)} KB)`);
}

function makeBuffer(seconds) {
  return new Float32Array(Math.floor(SAMPLE_RATE * seconds));
}

function addTone(buf, startSec, durSec, freq, amp, type = 'sine', attack = 0.01, decay = 0.2) {
  const start = Math.floor(startSec * SAMPLE_RATE);
  const len = Math.floor(durSec * SAMPLE_RATE);
  for (let i = 0; i < len && start + i < buf.length; i++) {
    const t = i / SAMPLE_RATE;
    const envA = attack > 0 ? Math.min(1, t / attack) : 1;
    const envD = Math.exp(-t / Math.max(0.01, decay));
    const fadeOut = (len - i) < 400 ? (len - i) / 400 : 1;
    const phase = 2 * Math.PI * freq * t;
    let wave = 0;
    if (type === 'sine') wave = Math.sin(phase);
    else if (type === 'triangle') wave = 2 * Math.abs(2 * ((freq * t) % 1) - 1) - 1;
    else if (type === 'bell') {
      wave = Math.sin(phase) * 0.6 + Math.sin(phase * 2.0) * 0.25 + Math.sin(phase * 3.01) * 0.15;
    } else if (type === 'piano') {
      wave = Math.sin(phase) * 0.65 + Math.sin(phase * 2) * 0.22 * Math.exp(-t * 2.5) + Math.sin(phase * 3) * 0.1 * Math.exp(-t * 4);
    }
    buf[start + i] += wave * amp * envA * envD * fadeOut;
  }
}

function addSimpleReverb(buf, delayMs = 95, feedback = 0.32) {
  const delaySamples = Math.floor((delayMs / 1000) * SAMPLE_RATE);
  const out = new Float32Array(buf.length);
  for (let i = 0; i < buf.length; i++) {
    const dry = buf[i];
    const wet = i >= delaySamples ? out[i - delaySamples] * feedback : 0;
    out[i] = dry + wet;
  }
  return out;
}

// 1. click.mp3 - clique tátil sombrio/madeira
{
  const buf = makeBuffer(0.08);
  addTone(buf, 0, 0.06, 620, 0.28, 'triangle', 0.002, 0.015);
  addTone(buf, 0.005, 0.05, 240, 0.22, 'sine', 0.002, 0.018);
  writeMp3('click.mp3', buf);
}

// 2. hover.mp3 - sussurro metálico sutil
{
  const buf = makeBuffer(0.09);
  addTone(buf, 0, 0.08, 980, 0.08, 'sine', 0.012, 0.03);
  addTone(buf, 0.01, 0.07, 1470, 0.05, 'sine', 0.012, 0.025);
  writeMp3('hover.mp3', buf);
}

// 3. compra.mp3 - tilintar de moedas + acorde dourado satisfatório
{
  let buf = makeBuffer(1.4);
  // Moedas caindo rapidamente
  addTone(buf, 0.00, 0.35, 2093.0, 0.22, 'bell', 0.003, 0.12);
  addTone(buf, 0.07, 0.35, 2637.0, 0.20, 'bell', 0.003, 0.13);
  addTone(buf, 0.14, 0.45, 3135.9, 0.22, 'bell', 0.003, 0.16);
  // Acorde solene de fechamento (A menor / Dourado)
  addTone(buf, 0.24, 1.0, 440.0, 0.22, 'piano', 0.015, 0.55);
  addTone(buf, 0.27, 1.0, 523.25, 0.18, 'piano', 0.015, 0.55);
  addTone(buf, 0.30, 1.0, 659.25, 0.20, 'piano', 0.015, 0.65);
  buf = addSimpleReverb(buf, 85, 0.35);
  writeMp3('compra.mp3', buf);
}

// 4. erro_esgotado.mp3 - trava grave / selo fechado
{
  let buf = makeBuffer(0.65);
  addTone(buf, 0.00, 0.30, 146.83, 0.42, 'triangle', 0.005, 0.14);
  addTone(buf, 0.00, 0.30, 155.56, 0.22, 'sine', 0.005, 0.14); // dissonância leve
  addTone(buf, 0.14, 0.42, 110.0, 0.45, 'triangle', 0.008, 0.22);
  buf = addSimpleReverb(buf, 60, 0.25);
  writeMp3('erro_esgotado.mp3', buf);
}

// 5. remover_carrinho.mp3 - retirada descendente suave
{
  let buf = makeBuffer(0.45);
  addTone(buf, 0.00, 0.20, 523.25, 0.22, 'sine', 0.006, 0.09);
  addTone(buf, 0.09, 0.30, 349.23, 0.24, 'sine', 0.006, 0.14);
  buf = addSimpleReverb(buf, 55, 0.22);
  writeMp3('remover_carrinho.mp3', buf);
}

// 6. notificacao_divina.mp3 - sino etéreo dourado reverberante
{
  let buf = makeBuffer(2.4);
  addTone(buf, 0.00, 2.0, 880.0, 0.24, 'bell', 0.01, 0.95);
  addTone(buf, 0.08, 2.0, 1318.5, 0.20, 'bell', 0.01, 1.05);
  addTone(buf, 0.18, 2.1, 1760.0, 0.18, 'bell', 0.012, 1.15);
  addTone(buf, 0.26, 1.9, 2637.0, 0.10, 'sine', 0.02, 1.0);
  buf = addSimpleReverb(buf, 135, 0.48);
  writeMp3('notificacao_divina.mp3', buf);
}

// 7. musica_ambiente.mp3 - Tema Saferoom Dark Fantasy em loop (16 segundos, progressão Am - Fmaj7 - Dm9 - E7)
{
  const LOOP_SEC = 16.0;
  let buf = makeBuffer(LOOP_SEC);

  const chords = [
    // [start, dur, bass, padNotes[], arpNotes[]]
    [0.0, 4.0, 110.00, [220.00, 261.63, 329.63], [440.00, 523.25, 659.25, 523.25, 440.00, 659.25, 783.99, 659.25]], // Am
    [4.0, 4.0, 87.31,  [174.61, 220.00, 261.63, 329.63], [349.23, 440.00, 523.25, 659.25, 523.25, 440.00, 523.25, 440.00]], // Fmaj7
    [8.0, 4.0, 73.42,  [146.83, 220.00, 261.63, 329.63], [293.66, 349.23, 440.00, 523.25, 440.00, 349.23, 329.63, 293.66]], // Dm9
    [12.0, 4.0, 82.41, [164.81, 207.65, 246.94, 293.66], [329.63, 415.30, 493.88, 587.33, 493.88, 415.30, 329.63, 246.94]]  // E7
  ];

  for (const [start, dur, bass, pad, arp] of chords) {
    // Baixo profundo quente
    addTone(buf, start, dur, bass, 0.16, 'sine', 0.45, 2.8);
    // Pad suave atmosférico
    for (const pFreq of pad) {
      addTone(buf, start, dur, pFreq, 0.065, 'sine', 0.65, 3.2);
    }
    // Arpejo nostálgico estilo saferoom
    const step = dur / arp.length;
    arp.forEach((nFreq, idx) => {
      addTone(buf, start + idx * step, 1.4, nFreq, 0.12, 'piano', 0.015, 0.72);
    });
  }

  buf = addSimpleReverb(buf, 160, 0.42);
  // Crossfade suave nas bordas para loop perfeito sem estalo
  const fadeSamples = Math.floor(SAMPLE_RATE * 0.08);
  for (let i = 0; i < fadeSamples; i++) {
    const g = i / fadeSamples;
    buf[i] *= g;
    buf[buf.length - 1 - i] *= g;
  }

  writeMp3('musica_ambiente.mp3', buf);
}

// 8. adicionar_carrinho.mp3 - moeda/bolsa encorpada ao colocar item na sacola
{
  let buf = makeBuffer(0.45);
  addTone(buf, 0.00, 0.22, 587.33, 0.22, 'bell', 0.004, 0.09);
  addTone(buf, 0.07, 0.30, 880.00, 0.25, 'bell', 0.004, 0.14);
  buf = addSimpleReverb(buf, 60, 0.25);
  writeMp3('adicionar_carrinho.mp3', buf);
}

// 9. seta.mp3 - deslize suave de pergaminho/madeira para setas do carrossel
{
  const buf = makeBuffer(0.11);
  addTone(buf, 0.00, 0.08, 420.0, 0.18, 'triangle', 0.004, 0.025);
  addTone(buf, 0.02, 0.08, 630.0, 0.15, 'sine', 0.004, 0.03);
  writeMp3('seta.mp3', buf);
}

console.log('Todos os arquivos MP3 foram gerados com sucesso em /public/audio.');
