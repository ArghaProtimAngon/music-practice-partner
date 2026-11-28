'use strict';

const $ = id => document.getElementById(id);
const names = ['C','C♯','D','D♯','E','F','F♯','G','G♯','A','A♯','B'];
const noteName = midi => names[midi % 12] + (Math.floor(midi / 12) - 1);
const supportNames = ['Accompaniment off', 'Chords only', 'Melody + chords'];
const day = 86400000;
const cueLeadMs = 250;
const earlyGraceMs = 30;
const countInBeats = 4;
const warpWindow = 8;
const skipCost = 0.85;
const extraCost = 2.9;
const wrongPitchCost = 6;
const keys = [
  ['A',0],['W',1],['S',2],['E',3],['D',4],['F',5],['T',6],
  ['G',7],['Y',8],['H',9],['U',10],['J',11],['K',12],
  ['O',13],['L',14],['P',15],[';',16],["'",17]
];
const builtIn = {
  title: 'Ode to Joy',
  id: 'ode-to-joy-v1',
  bars: [
    [[64,64,65,67],[48,52,55]], [[67,65,64,62],[43,47,50]],
    [[60,60,62,64],[48,52,55]], [[64,62,62],[43,47,50]],
    [[64,64,65,67],[48,52,55]], [[67,65,64,62],[43,47,50]],
    [[60,60,62,64],[48,52,55]], [[62,60,60],[48,52,55]]
  ].map(([melody,chord], index) => ({
    label: String(index + 1),
    notes: melody.map((midi, i) => ({
      midi, beat: melody.length === 3 ? [0,1.5,2][i] : i,
      duration: melody.length === 3 ? [1.5,.5,2][i] : 1
    })),
    chords: [{ beat: 0, midi: chord }], duration: 4
  }))
};

let piece = builtIn;
let octave = 4;
let selected = null;
let attempt = null;
let audio;
let timer;
let cueFrame = null;
let progress = {};
const held = new Map();
const sounding = new Set();
const keyButtons = new Map();

function notice(message) {
  $('notice').textContent = message;
  $('notice').hidden = !message;
}

function loadProgress() {
  try {
    progress = JSON.parse(localStorage.getItem('music-partner:' + piece.id)) || {};
  } catch {
    progress = {};
    notice('Saved progress could not be loaded in this browser.');
  }
}

function saveProgress() {
  try {
    localStorage.setItem('music-partner:' + piece.id, JSON.stringify(progress));
  } catch {
    notice('Progress is available for this visit. Browser storage is unavailable.');
  }
}

function record(index) {
  return progress[index] ??= { level: 2, streak: 0, box: 1, due: 0 };
}

function grade(index, errors, now = Date.now()) {
  const item = record(index);
  if (errors.wrong + errors.missed + errors.early + errors.late) {
    item.level = Math.min(2, item.level + 1);
    item.streak = 0;
    item.box = 1;
    item.due = 0;
  } else {
    item.streak++;
    if (item.streak === 2) {
      item.level = Math.max(0, item.level - 1);
      item.streak = 0;
    }
    item.box = Math.min(3, item.box + 1);
    item.due = now + (item.box === 2 ? 3 : 7) * day;
  }
  saveProgress();
}

function enableAudio() {
  try {
    audio ??= new (window.AudioContext || window.webkitAudioContext)();
    if (audio.state === 'suspended') audio.resume().catch(() => notice('Audio could not start.'));
  } catch {
    notice('Audio is unavailable in this browser. You can still practice the notes.');
  }
}

function tone(midi, seconds, volume, type = 'sine', when = audio?.currentTime) {
  if (!audio) return;
  const oscillator = audio.createOscillator();
  const gain = audio.createGain();
  oscillator.type = type;
  oscillator.frequency.value = 440 * 2 ** ((midi - 69) / 12);
  gain.gain.setValueAtTime(.0001, when);
  gain.gain.exponentialRampToValueAtTime(volume, when + .02);
  gain.gain.exponentialRampToValueAtTime(.0001, when + seconds);
  oscillator.connect(gain).connect(audio.destination);
  oscillator.start(when);
  oscillator.stop(when + seconds + .01);
  sounding.add(oscillator);
  oscillator.onended = () => { sounding.delete(oscillator); gain.disconnect(); };
}

function clearSound() {
  clearTimeout(timer);
  for (const voice of sounding) {
    try { voice.stop(); } catch { /* Voice already ended. */ }
  }
}

function effectiveLevel() {
  if (attempt.solo && !attempt.rescue) return 0;
  return attempt.rescue ? 2 : record(attempt.bar).level;
}

function cue(immediate = false) {
  clearTimeout(timer);
  const run = attempt;
  if (!run) return;
  const bar = piece.bars[run.bar];
  const next = bar.notes[run.next];
  const level = effectiveLevel();
  if (!level) return;
  const previous = bar.notes[run.next - 1];
  const chords = bar.chords.filter(chord => chord.beat <= next.beat && (!previous || chord.beat > previous.beat));
  const chord = chords.at(-1);
  const delay = Math.max(0, run.due - performance.now());
  const sound = () => {
    if (attempt !== run || bar.notes[run.next] !== next) return;
    if (level === 2) tone(next.midi, .33, .055, 'triangle');
    if (chord) for (const pitch of chord.midi) tone(pitch, .62, .034);
  };
  if (immediate) sound();
  else timer = setTimeout(sound, delay);
}

class OnlineScoreFollower {
  constructor(bars, first, last) {
    this.score = [];
    let beat = 0;
    for (let bar = first; bar <= last; bar++) {
      bars[bar].notes.forEach((note, index) => {
        this.score.push({ bar, index, midi: note.midi, beat: beat + note.beat });
      });
      beat += bars[bar].duration;
    }
    this.position = 0;
    this.row = new Map([[0, 0]]);
  }

  push(midi, time, due, beatMs) {
    const start = this.position;
    const end = Math.min(this.score.length, start + warpWindow);
    const row = new Map();
    // Columns count consumed score notes. Vertical/horizontal moves are extra/missed
    // events; the diagonal aligns a played onset to a scored onset.
    let bestColumn = start;
    let bestCost = this.row.get(start) + extraCost;
    row.set(start, bestCost);
    let previous = this.row.get(start);
    for (let column = start + 1; column <= end; column++) {
      const target = this.score[column - 1];
      const pitchMatches = target.midi === midi;
      const expected = due + (target.beat - this.score[start].beat) * beatMs;
      const timingCost = Math.min(1, Math.abs(time - expected) / beatMs) * .9;
      const diagonal = previous + (pitchMatches ? timingCost : wrongPitchCost);
      // Extend the old row if the band has advanced since the last input.
      previous = Math.min(this.row.get(column) ?? Infinity, previous + skipCost);
      const cost = Math.min(diagonal, previous + extraCost, row.get(column - 1) + skipCost);
      row.set(column, cost);
      if (pitchMatches && diagonal === cost && cost < bestCost) {
        bestCost = cost;
        bestColumn = column;
      }
    }
    // Commit the best endpoint so cues and bar grades stay monotonic.
    this.position = bestColumn;
    this.row = new Map([...row]
      .filter(([column]) => column >= bestColumn)
      .map(([column, cost]) => [column, cost - bestCost]));
    return bestColumn === start ? null : this.score[bestColumn - 1];
  }
}

function begin(solo) {
  enableAudio();
  clearSound();
  $('results').replaceChildren();
  const beatMs = 60000 / Number($('tempo').value);
  const countInStart = performance.now() + 50;
  const countInEnd = countInStart + countInBeats * beatMs;
  attempt = {
    solo, beatMs, bar: selected ?? 0, end: selected ?? piece.bars.length - 1,
    countInStart, countInEnd, next: 0, due: countInEnd, lastTime: null, lastBeat: null,
    rescue: false, errors: new Map(), marks: new Map(), results: []
  };
  attempt.follower = new OnlineScoreFollower(piece.bars, attempt.bar, attempt.end);
  if (audio) {
    const start = audio.currentTime + Math.max(0, countInStart - performance.now()) / 1000;
    for (let beat = 0; beat < countInBeats; beat++) {
      tone(beat === 0 ? 96 : 84, .085, .18, 'triangle', start + beat * beatMs / 1000);
    }
  }
  attempt.due += piece.bars[attempt.bar].notes[0].beat * beatMs;
  cue();
  render();
}

function errorsFor(index) {
  if (!attempt.errors.has(index)) {
    attempt.errors.set(index, { wrong: 0, missed: 0, early: 0, late: 0 });
  }
  return attempt.errors.get(index);
}

function completeBar() {
  const run = attempt;
  const errors = errorsFor(run.bar);
  const before = record(run.bar).level;
  if (!run.solo) grade(run.bar, errors);
  const { level, streak } = record(run.bar);
  run.results.push({ index: run.bar, errors, before, level, streak });
  renderResults(run.results, run.solo, run.rescue);
}

function finish() {
  clearSound();
  attempt = null;
  render();
}

function endAttempt() {
  if (attempt.next || attempt.errors.has(attempt.bar)) {
    const bar = piece.bars[attempt.bar];
    errorsFor(attempt.bar).missed += bar.notes.length - attempt.next;
    completeBar();
  }
  finish();
}

function playNote(midi) {
  const time = performance.now();
  tone(midi, .46, .13, 'triangle');
  const run = attempt;
  if (!run || time < run.countInEnd - cueLeadMs) return;
  const match = run.follower.push(midi, time, run.due, run.beatMs);
  if (!match) {
    errorsFor(run.bar).wrong++;
    render('Unexpected note ' + noteName(midi) + '. Try the next note again.');
    return;
  }
  while (run.bar < match.bar) {
    const bar = piece.bars[run.bar];
    markMissed(bar.notes.length);
    completeBar();
    const following = piece.bars[run.bar + 1];
    run.due += (bar.duration - bar.notes[run.next].beat + following.notes[0].beat) * run.beatMs;
    run.bar++;
    run.next = 0;
  }
  playMatched(time, match);
}

function markMissed(until) {
  const run = attempt;
  for (let i = run.next; i < until; i++) run.marks.set(run.bar + ':' + i, 'missed');
  errorsFor(run.bar).missed += until - run.next;
}

function playMatched(time, match) {
  const run = attempt;
  const bar = piece.bars[run.bar];
  const note = bar.notes[match.index];
  const errors = errorsFor(run.bar);
  markMissed(match.index);
  const expected = run.due + (note.beat - bar.notes[run.next].beat) * run.beatMs;
  const delta = time - expected;
  if (match.index === run.next && time < run.due) cue(true);
  const tolerance = Math.max(140, run.beatMs * .3);
  if (delta < -earlyGraceMs) errors.early++;
  if (delta > tolerance) errors.late++;
  if (run.lastTime !== null) {
    const span = match.beat - run.lastBeat;
    const observed = (time - run.lastTime) / span;
    if (span > 0 && observed >= 250 && observed <= 1800) {
      run.beatMs = .65 * run.beatMs + .35 * observed;
    }
  }
  run.lastTime = time;
  run.lastBeat = match.beat;
  run.marks.set(run.bar + ':' + match.index, 'done');
  run.next = match.index + 1;

  if (run.next === bar.notes.length) {
    completeBar();
    if (run.bar === run.end) {
      clearTimeout(timer);
      attempt = null;
      render('Attempt complete.');
      return;
    }
    run.bar++;
    run.next = 0;
    run.due = time + (bar.duration - note.beat + piece.bars[run.bar].notes[0].beat) * run.beatMs;
  } else {
    run.due = time + (bar.notes[run.next].beat - note.beat) * run.beatMs;
  }
  cue();
  render();
}

function restoreHelp() {
  if (!attempt) return;
  attempt.rescue = true;
  cue(performance.now() >= attempt.countInEnd);
  render('Full accompaniment restored for this attempt.');
}

function renderResults(results, solo, rescue) {
  const fragment = document.createDocumentFragment();
  for (const { index, errors, before, level, streak } of results) {
    const article = document.createElement('article');
    const heading = document.createElement('strong');
    heading.textContent = 'Bar ' + piece.bars[index].label;
    const detail = document.createElement('p');
    const counts = Object.entries(errors).filter(([, count]) => count);
    detail.textContent = counts.length ? counts.map(([name, count]) => count + ' ' + name).join(' · ') : 'Clean';
    const support = document.createElement('p');
    support.textContent = solo
      ? (rescue ? 'Solo mode · Help restored' : 'Solo attempt')
      : before !== level
        ? (level < before ? 'Help reduced to ' : 'Help restored to ') + supportNames[level].toLowerCase()
        : level > 0
          ? supportNames[level] + ' · ' + streak + '/2 clean for less help'
          : supportNames[level];
    article.append(heading, detail, support);
    fragment.append(article);
  }
  $('results').replaceChildren(fragment);
}

function pick(index) {
  if (attempt) return;
  selected = index;
  render();
}

function renderQueue() {
  const rows = [];
  piece.bars.forEach((bar, index) => {
    const item = record(index);
    if (item.due > Date.now()) return;
    const button = document.createElement('button');
    button.className = 'queue-row';
    button.disabled = Boolean(attempt);
    const label = document.createElement('span');
    label.textContent = 'Bar ' + bar.label;
    const due = document.createElement('span');
    due.textContent = item.box === 1 ? 'Every session' : 'Review due';
    button.append(label, due);
    button.onclick = () => pick(index);
    rows.push(button);
  });
  if (!rows.length) {
    const empty = document.createElement('p');
    const next = Math.min(...piece.bars.map((_, index) => record(index).due));
    empty.textContent = 'Next review ' + new Date(next).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + '.';
    rows.push(empty);
  }
  $('queue').replaceChildren(...rows);
}

function render(message) {
  $('title').textContent = piece.title;
  $('range').textContent = selected === null ? piece.bars.length + ' bars · Whole piece' : 'Single-bar practice · Bar ' + piece.bars[selected].label;
  $('all').disabled = Boolean(attempt) || selected === null;
  const score = $('score');
  const scroll = score.scrollTop;
  const focusIndex = score.contains(document.activeElement) ? document.activeElement.dataset.index : undefined;
  let current;
  score.replaceChildren(...piece.bars.map((bar, index) => {
    const button = document.createElement('button');
    button.className = 'bar';
    button.dataset.index = index;
    button.onclick = () => pick(index);
    button.disabled = Boolean(attempt);
    button.setAttribute('aria-pressed', String(selected === index));
    const isCurrent = (attempt ? attempt.bar : selected) === index;
    if (isCurrent) {
      current = button;
      button.classList.add('current');
    }
    const head = document.createElement('span');
    head.className = 'bar-head';
    const label = document.createElement('strong');
    label.textContent = 'Bar ' + bar.label;
    const support = document.createElement('span');
    support.className = 'support';
    const item = record(index);
    support.textContent = supportNames[isCurrent && attempt ? effectiveLevel() : item.level];
    head.append(label, support);
    const notes = document.createElement('span');
    notes.className = 'notes';
    bar.notes.forEach(({ midi }, i) => {
      const tag = document.createElement('span');
      const next = attempt && isCurrent && attempt.next === i && effectiveLevel() > 0;
      tag.className = 'note ' + (next ? 'next' : attempt?.marks.get(index + ':' + i) || '');
      tag.textContent = noteName(midi);
      notes.append(tag);
    });
    const progressText = document.createElement('span');
    progressText.className = 'bar-progress';
    progressText.textContent = item.level > 0
      ? item.streak + '/2 clean attempts for less help'
      : 'Practicing without accompaniment';
    button.append(head, notes, progressText);
    return button;
  }));
  score.scrollTop = scroll;
  if (focusIndex !== undefined) score.children[Number(focusIndex)]?.focus({ preventScroll: true });
  if (current && attempt) {
    const view = score.getBoundingClientRect();
    const bounds = current.getBoundingClientRect();
    if (bounds.bottom > view.bottom) score.scrollTop += bounds.bottom - view.bottom;
    if (bounds.top < view.top) score.scrollTop -= view.top - bounds.top;
  }
  $('start').textContent = attempt ? 'Finish attempt'
    : selected === null ? 'Start whole piece' : 'Start bar ' + piece.bars[selected].label;
  $('solo').disabled = Boolean(attempt);
  $('tempo').disabled = Boolean(attempt);
  $('help').disabled = !attempt;
  const nextNote = attempt && piece.bars[attempt.bar].notes[attempt.next].midi;
  const mapped = keys.some(([, offset]) => 12 * (octave + 1) + offset === nextNote);
  $('status').textContent = message || (attempt
    ? effectiveLevel() === 0 ? 'Playing without accompaniment' :
      'Next: ' + noteName(nextNote) + (mapped ? ' · ' + Math.round(60000 / attempt.beatMs) + ' BPM' : ' · Adjust the keyboard octave')
    : selected === null ? 'Ready to practice the whole piece.' : 'Ready to practice bar ' + piece.bars[selected].label + '.');
  updatePiano();
  renderQueue();
}

function updatePiano() {

  for (const [offset, button] of keyButtons) {
    const midi = 12 * (octave + 1) + offset;
    button.firstChild.textContent = noteName(midi);
    button.setAttribute('aria-label', noteName(midi) + ' · ' + button.lastChild.textContent);
    button.classList.toggle('active', [...held.values()].includes(offset));

  }
  refreshTimingCue();
  $('octave').textContent = 'Octave ' + octave;
  $('down').disabled = octave <= 1;
  $('up').disabled = octave >= 7;
}

function timingPhase(time, due, beatMs) {
  const remaining = due - time;
  if (remaining > cueLeadMs) return 'upcoming';
  if (remaining > 0) return 'ready';
  if (-remaining <= Math.max(140, beatMs * .3)) return 'press';
  return 'late';
}

function refreshTimingCue(time = performance.now()) {
  if (cueFrame !== null) {
    cancelAnimationFrame(cueFrame);
    cueFrame = null;
  }
  const counting = attempt && time < attempt.countInEnd;
  const run = attempt && effectiveLevel() > 0 ? attempt : null;
  $('piano').dataset.unassisted = attempt && !run ? 'true' : 'false';
  const target = run ? piece.bars[run.bar].notes[run.next].midi : null;
  const phase = run && timingPhase(time, run.due, run.beatMs);
  let instruction = attempt && !run ? 'Timing cues off' : 'Red: wait · Green: press';
  for (const [offset, button] of keyButtons) {
    const isTarget = 12 * (octave + 1) + offset === target;
    button.dataset.cue = isTarget ? phase : '';
    if (isTarget) {
      const key = button.lastChild.textContent;
      instruction = {
        upcoming: 'Next key: ',
        ready: 'Get ready: ',
        press: 'Press now: ',
        late: 'Late — press '
      }[phase] + key;
    }
  }
  if (counting && (!run || phase === 'upcoming')) {
    const beat = Math.floor((time - attempt.countInStart) / attempt.beatMs) + 1;
    instruction = beat > 0 ? 'Count-in · ' + beat + ' / ' + countInBeats : 'Play after four clicks';
  }
  const label = $('timing-cue');
  if (label.textContent !== instruction) label.textContent = instruction;
  if (counting || (run && phase !== 'late')) {
    cueFrame = requestAnimationFrame(timestamp => {
      cueFrame = null;
      refreshTimingCue(timestamp);
    });
  }
}
function press(source, offset) {
  if (held.has(source)) return;
  enableAudio();
  held.set(source, offset);
  playNote(12 * (octave + 1) + offset);
  updatePiano();
}

function release(source) {
  if (held.delete(source)) updatePiano();
}

function setupPiano() {
  let whites = 0;
  for (const [key, offset] of keys) {
    const black = names[offset % 12].includes('♯');
    const button = document.createElement('button');
    button.className = black ? 'black' : 'white';
    if (black) button.style.left = (100 * whites / 11) + '%';
    else whites++;
    const note = document.createElement('small');
    const label = document.createElement('kbd');
    label.textContent = key;
    button.append(note, label);
    button.onpointerdown = event => {
      event.preventDefault();
      button.setPointerCapture(event.pointerId);
      press('pointer:' + event.pointerId, offset);
    };
    button.onlostpointercapture = event => release('pointer:' + event.pointerId);
    button.onclick = event => {
      if (event.detail === 0) {
        press('button', offset);
        release('button');
      }
    };
    keyButtons.set(offset, button);
    $('piano').append(button);
  }
}

function changeOctave(delta) {
  octave = Math.min(7, Math.max(1, octave + delta));
  held.clear();
  render();
}

function child(node, name) {
  return [...node.children].find(element => element.localName === name);
}

function value(node, name) {
  return child(node, name)?.textContent.trim();
}

const steps = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const chordIntervals = {
  major: [0,4,7], minor: [0,3,7], dominant: [0,4,7,10],
  'major-seventh': [0,4,7,11], 'minor-seventh': [0,3,7,10],
  diminished: [0,3,6], augmented: [0,4,8], 'suspended-fourth': [0,5,7]
};

function parseScore(xml, filename) {
  const root = new DOMParser().parseFromString(xml, 'application/xml').documentElement;
  if (root.localName !== 'score-partwise') throw new Error('Choose a MusicXML score in partwise format.');
  const part = child(root, 'part');
  if (!part) throw new Error('The score has no playable part.');
  let divisions = 1;
  const bars = [];
  for (const measure of [...part.children].filter(node => node.localName === 'measure')) {
    let beat = 0;
    const notes = [];
    const chords = [];
    for (const element of measure.children) {
      switch (element.localName) {
        case 'attributes': {
          const nextDivisions = value(element, 'divisions');
          if (nextDivisions) divisions = Number(nextDivisions);
          break;
        }
        case 'backup':
          throw new Error('Use a score with a single melody voice in its first part.');
        case 'forward':
          beat += Number(value(element, 'duration')) / divisions;
          break;
        case 'note': {
          if (child(element, 'grace')) break;
          if (child(element, 'chord')) throw new Error('Use a single-note melody. Chord symbols can supply accompaniment.');
          const duration = Number(value(element, 'duration')) / divisions;
          if (!(duration > 0 && Number.isFinite(duration))) throw new Error('A note has an invalid duration.');
          const pitch = child(element, 'pitch');
          if (pitch) {
            const midi = (Number(value(pitch, 'octave')) + 1) * 12 +
              steps[value(pitch, 'step')] + Number(value(pitch, 'alter') ?? 0);
            if (!Number.isInteger(midi) || midi < 24 || midi > 113) throw new Error('A note is outside the playable keyboard range.');
            const tied = [...element.children].some(tag => tag.localName === 'tie' && tag.getAttribute('type') === 'stop');
            if (!tied) notes.push({ midi, beat, duration });
          }
          beat += duration;
          break;
        }
        case 'harmony': {
          const rootPitch = child(element, 'root');
          const intervals = chordIntervals[value(element, 'kind')];
          if (!rootPitch || !intervals) break;
          const midi = 48 + steps[value(rootPitch, 'root-step')] + Number(value(rootPitch, 'root-alter') ?? 0);
          if (Number.isInteger(midi)) chords.push({
            beat: beat + Number(value(element, 'offset') ?? 0) / divisions,
            midi: intervals.map(interval => midi + interval)
          });
          break;
        }
      }
    }
    if (notes.length) {
      bars.push({
        label: measure.getAttribute('number') || String(bars.length + 1),
        notes, chords: chords.sort((a, b) => a.beat - b.beat), duration: beat
      });
    } else if (bars.length) {
      bars.at(-1).duration += beat;
    }
  }
  if (!bars.length) throw new Error('The first part has no playable notes.');
  let hash = 2166136261;
  for (const character of JSON.stringify(bars)) hash = Math.imul(hash ^ character.charCodeAt(0), 16777619);
  const work = child(root, 'work');
  return {
    title: value(root, 'movement-title') || (work && value(work, 'work-title')) || filename,
    id: 'xml-v1-' + (hash >>> 0).toString(16),
    bars
  };
}

$('file').onchange = async event => {
  const file = event.target.files[0];
  if (!file) return;
  notice('');
  try {
    const imported = parseScore(await file.text(), file.name);
    finish();
    piece = imported;
    selected = null;
    octave = Math.min(7, Math.max(1, Math.floor(piece.bars[0].notes[0].midi / 12) - 1));
    $('results').textContent = 'Play a bar to see your note and timing feedback.';
    loadProgress();
    render();
  } catch (error) {
    notice(error.message);
  } finally {
    event.target.value = '';
  }
};

$('start').onclick = () => attempt ? endAttempt() : begin(false);
$('solo').onclick = () => begin(true);
$('help').onclick = restoreHelp;
$('all').onclick = () => pick(null);
$('down').onclick = () => changeOctave(-1);
$('up').onclick = () => changeOctave(1);

const keyboard = new Map(keys);
window.addEventListener('keydown', event => {
  if (event.ctrlKey || event.altKey || event.metaKey || event.isComposing ||
      event.target.closest?.('input, select, textarea, [contenteditable]')) return;
  if (event.key === 'Escape' && attempt && !event.repeat) restoreHelp();
  const offset = keyboard.get(event.key.toUpperCase());
  if (offset === undefined) return;
  event.preventDefault();
  if (!event.repeat) press(event.code, offset);
});
window.addEventListener('keyup', event => release(event.code));
window.addEventListener('blur', () => {
  held.clear();
  updatePiano();
});

loadProgress();
setupPiano();
render();




