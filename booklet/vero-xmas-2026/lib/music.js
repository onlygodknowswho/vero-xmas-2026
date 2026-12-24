// Background music for the booklet: plays lib/stille-nacht.mid with a tiny Web Audio synth, no soundfont, no CDN.
// It starts at the first page turn (next / previous button, arrow key, or a tap or drag on the book) because
// browsers only allow sound after a user gesture. There is no music button. It loops, fades in, and pauses when the
// tab is hidden.
(function () {
  'use strict';

  var MIDI_URL = 'lib/stille-nacht.mid';
  var MASTER_LEVEL = 0.22;        // overall volume, kept low so it stays a backsound
  var FADE_IN_SECONDS = 2.5;
  var LOOP_GAP_SECONDS = 2.5;     // silence between two passes
  var LOOK_AHEAD_SECONDS = 4;     // schedule the next pass this long before the current one ends

  // ---- MIDI reading -------------------------------------------------------------------------------------------

  function readVarLength(view, state) {
    var value = 0;
    var byte;
    do {
      byte = view.getUint8(state.pos);
      state.pos += 1;
      value = (value * 128) + (byte & 0x7f);
    } while (byte & 0x80);
    return value;
  }

  // Returns { notes: [{ time, duration, pitch, velocity, track }], length, melodyTrack } with times in seconds.
  function parseMidi(buffer) {
    var view = new DataView(buffer);
    var ticksPerQuarter = view.getUint16(12);
    var trackCount = view.getUint16(10);
    var pos = 14;
    var tempoChanges = [{ tick: 0, microsPerQuarter: 500000 }];
    var rawNotes = [];

    for (var trackIndex = 0; trackIndex < trackCount; trackIndex++) {
      var trackEnd = pos + 8 + view.getUint32(pos + 4);
      var state = { pos: pos + 8 };
      var tick = 0;
      var status = 0;
      var open = {};
      while (state.pos < trackEnd) {
        tick += readVarLength(view, state);
        var first = view.getUint8(state.pos);
        if (first === 0xff) {
          var metaType = view.getUint8(state.pos + 1);
          var metaLength = view.getUint8(state.pos + 2);
          if (metaType === 0x51 && metaLength === 3) {
            var micros = (view.getUint8(state.pos + 3) * 65536) + (view.getUint8(state.pos + 4) * 256) +
              view.getUint8(state.pos + 5);
            tempoChanges.push({ tick: tick, microsPerQuarter: micros });
          }
          state.pos += 3 + metaLength;
        } else if (first === 0xf0 || first === 0xf7) {
          state.pos += 2 + view.getUint8(state.pos + 1);
        } else {
          if (first & 0x80) {
            status = first;
            state.pos += 1;
          }
          var kind = status & 0xf0;
          var channel = status & 0x0f;
          if (kind === 0xc0 || kind === 0xd0) {
            state.pos += 1;
          } else {
            var data1 = view.getUint8(state.pos);
            var data2 = view.getUint8(state.pos + 1);
            state.pos += 2;
            var key = channel + ':' + data1;
            if (kind === 0x90 && data2 > 0) {
              open[key] = { tick: tick, velocity: data2 };
            } else if (kind === 0x80 || kind === 0x90) {
              var began = open[key];
              if (began && channel !== 9) {
                rawNotes.push({ startTick: began.tick, endTick: tick, pitch: data1, velocity: began.velocity,
                  track: trackIndex });
              }
              delete open[key];
            }
          }
        }
      }
      pos = trackEnd;
    }

    tempoChanges.sort(function (a, b) { return a.tick - b.tick; });

    function tickToSeconds(targetTick) {
      var seconds = 0;
      var lastTick = 0;
      var micros = tempoChanges[0].microsPerQuarter;
      for (var i = 0; i < tempoChanges.length; i++) {
        if (tempoChanges[i].tick >= targetTick) { break; }
        seconds += ((tempoChanges[i].tick - lastTick) / ticksPerQuarter) * (micros / 1000000);
        lastTick = tempoChanges[i].tick;
        micros = tempoChanges[i].microsPerQuarter;
      }
      return seconds + (((targetTick - lastTick) / ticksPerQuarter) * (micros / 1000000));
    }

    var notes = [];
    var length = 0;
    var pitchSum = {};
    var pitchCount = {};
    rawNotes.forEach(function (raw) {
      var time = tickToSeconds(raw.startTick);
      var duration = Math.max(0.08, tickToSeconds(raw.endTick) - time);
      notes.push({ time: time, duration: duration, pitch: raw.pitch, velocity: raw.velocity, track: raw.track });
      length = Math.max(length, time + duration);
      pitchSum[raw.track] = (pitchSum[raw.track] || 0) + raw.pitch;
      pitchCount[raw.track] = (pitchCount[raw.track] || 0) + 1;
    });

    // The track with the highest average pitch is the tune; the other tracks are the accompaniment.
    var melodyTrack = -1;
    var highest = -1;
    Object.keys(pitchSum).forEach(function (track) {
      var average = pitchSum[track] / pitchCount[track];
      if (average > highest) {
        highest = average;
        melodyTrack = Number(track);
      }
    });
    return { notes: notes, length: length, melodyTrack: melodyTrack };
  }

  // ---- Sound --------------------------------------------------------------------------------------------------

  function frequencyOf(pitch) {
    return 440 * Math.pow(2, (pitch - 69) / 12);
  }

  // Tune: soft music-box tone, a sine with a quiet octave above it, held for the written length plus a short tail.
  function playMelodyNote(context, output, note, when) {
    var peak = 0.34 * (note.velocity / 127);
    var tail = 0.7;
    var stopAt = when + note.duration + tail;
    var gain = context.createGain();
    gain.gain.setValueAtTime(0.0001, when);
    gain.gain.linearRampToValueAtTime(peak, when + 0.03);
    gain.gain.setValueAtTime(peak * 0.8, when + Math.max(0.05, note.duration * 0.8));
    gain.gain.exponentialRampToValueAtTime(0.0001, stopAt);
    gain.connect(output);
    [[1, 1], [2, 0.22]].forEach(function (partial) {
      var oscillator = context.createOscillator();
      var partialGain = context.createGain();
      oscillator.type = 'sine';
      oscillator.frequency.value = frequencyOf(note.pitch) * partial[0];
      partialGain.gain.value = partial[1];
      oscillator.connect(partialGain);
      partialGain.connect(gain);
      oscillator.start(when);
      oscillator.stop(stopAt + 0.05);
    });
  }

  // Accompaniment: a soft pluck, a triangle wave through a low-pass filter that dies away quickly.
  function playPluckNote(context, output, note, when) {
    var peak = 0.26 * (note.velocity / 127);
    var stopAt = when + 1.6;
    var gain = context.createGain();
    gain.gain.setValueAtTime(0.0001, when);
    gain.gain.linearRampToValueAtTime(peak, when + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, stopAt);
    var filter = context.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = 1500;
    var oscillator = context.createOscillator();
    oscillator.type = 'triangle';
    oscillator.frequency.value = frequencyOf(note.pitch);
    oscillator.connect(filter);
    filter.connect(gain);
    gain.connect(output);
    oscillator.start(when);
    oscillator.stop(stopAt + 0.05);
  }

  // Schedules one full pass of the piece starting at startTime (audio clock seconds).
  function schedulePass(context, output, song, startTime) {
    song.notes.forEach(function (note) {
      var when = startTime + note.time;
      if (note.track === song.melodyTrack) {
        playMelodyNote(context, output, note, when);
      } else {
        playPluckNote(context, output, note, when);
      }
    });
  }

  // ---- Start on the first page turn ----------------------------------------------------------------------------

  var started = false;
  var context = null;
  var master = null;
  var song = null;
  var nextStart = 0;

  function loadSong() {
    return fetch(MIDI_URL)
      .then(function (response) {
        if (!response.ok) { throw new Error('midi ' + response.status); }
        return response.arrayBuffer();
      })
      .then(parseMidi);
  }

  function startLoop() {
    nextStart = context.currentTime + 0.4;
    schedulePass(context, master, song, nextStart);
    nextStart += song.length + LOOP_GAP_SECONDS;
    setInterval(function () {
      if (context.state !== 'running') { return; }
      if (context.currentTime > nextStart - LOOK_AHEAD_SECONDS) {
        schedulePass(context, master, song, nextStart);
        nextStart += song.length + LOOP_GAP_SECONDS;
      }
    }, 500);
  }

  function begin() {
    if (started) { return; }
    started = true;
    detach();
    var AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) { return; }
    try {
      context = new AudioContextClass();
      context.resume();
      // iOS and old Safari stay silent until something has played inside the gesture: play one silent sample.
      var silent = context.createBufferSource();
      silent.buffer = context.createBuffer(1, 1, 22050);
      silent.connect(context.destination);
      silent.start(0);

      var compressor = context.createDynamicsCompressor();
      compressor.connect(context.destination);
      master = context.createGain();
      master.gain.setValueAtTime(0.0001, context.currentTime);
      master.gain.linearRampToValueAtTime(MASTER_LEVEL, context.currentTime + FADE_IN_SECONDS);
      master.connect(compressor);
    } catch (error) {
      console.warn('music could not start', error);
      return;
    }
    loadSong().then(function (parsed) {
      song = parsed;
      startLoop();
    }).catch(function (error) {
      console.warn('music could not load', error);
    });
    document.addEventListener('visibilitychange', function () {
      if (!context) { return; }
      if (document.hidden) {
        context.suspend();
      } else {
        context.resume();
      }
    });
  }

  var gestureTargets = [];

  function onKey(event) {
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') { begin(); }
  }

  function attach() {
    var book = document.getElementById('bookbox');
    var next = document.getElementById('next');
    var prev = document.getElementById('prev');
    [next, prev, book].forEach(function (target) {
      if (!target) { return; }
      ['click', 'touchend', 'mouseup', 'pointerup'].forEach(function (name) {
        target.addEventListener(name, begin);
        gestureTargets.push([target, name]);
      });
    });
    document.addEventListener('keydown', onKey);
  }

  function detach() {
    gestureTargets.forEach(function (pair) {
      pair[0].removeEventListener(pair[1], begin);
    });
    document.removeEventListener('keydown', onKey);
  }

  attach();

  // Test hooks (used to render one pass offline and check it is not silent). Nothing here starts sound by itself.
  window.__veroMusic = {
    parseMidi: parseMidi,
    schedulePass: schedulePass,
    midiUrl: MIDI_URL,
    level: MASTER_LEVEL,
    status: function () {
      return {
        started: started,
        contextState: context ? context.state : null,
        time: context ? context.currentTime : null,
        loaded: !!song
      };
    }
  };
})();
