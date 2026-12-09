# handlers_creative.py — Live API features beyond mixing: clip editing,
# cross-track clip copies, grooves, Drum Rack choke groups, Rack macro
# variations, Simpler (including loading samples), audio clips from files,
# Live's scale, MIDI capture.
#
# Every handler takes (song, params) and returns a JSON-able dict; errors are
# returned as {'error': ...} and never raised.

from . import compat
from . import logger
from .handlers import _find_track_by_name, _find_clip, _safe_get, _all_tracks


# Clip.quantize / Song.midi_recording_quantization grid indices.
QUANTIZE_GRID = {
    '1/4': 1, '1/8': 2, '1/8t': 3, '1/8+1/8t': 4,
    '1/16': 5, '1/16t': 6, '1/16+1/16t': 7, '1/32': 8,
}
GROOVE_BASE = {'1/4': 0, '1/8': 1, '1/8t': 2, '1/16': 3, '1/16t': 4, '1/32': 5}
WARP_MODES = {'beats': 0, 'tones': 1, 'texture': 2, 're-pitch': 3, 'repitch': 3,
              'complex': 4, 'rex': 5, 'complex pro': 6, 'complexpro': 6}
LAUNCH_MODES = {'trigger': 0, 'gate': 1, 'toggle': 2, 'repeat': 3}
SCALES_HINT = ('Major, Minor, Dorian, Mixolydian, Lydian, Phrygian, Locrian, '
               'Whole Tone, Half-whole Dim., Whole-half Dim., Minor Blues, '
               'Minor Pentatonic, Major Pentatonic, Harmonic Minor, Melodic Minor, ...')
NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']


def _track(song, params, key='trackName'):
    t = _find_track_by_name(song, params.get(key, '') or '')
    if t is None:
        return None, {'error': 'track not found: {}'.format(params.get(key))}
    return t, None


def _drum_rack(track, rack_name=None):
    """First Drum Rack on the track (or the one named rack_name)."""
    for d in track.devices:
        if not getattr(d, 'can_have_drum_pads', False):
            continue
        if rack_name and d.name.lower().strip() != rack_name.lower().strip():
            continue
        return d
    return None


def _pad(rack, note):
    try:
        note = int(note)
    except (TypeError, ValueError):
        return None
    for p in rack.drum_pads:
        if p.note == note:
            return p
    return None


def _find_simpler(track, params):
    """Simpler addressed either by device name on the track, or by Drum Rack
    pad note (params.padNote) — the Simpler inside that pad's first chain."""
    if params.get('padNote') is not None:
        rack = _drum_rack(track, params.get('rackName'))
        if rack is None:
            return None, {'error': 'no Drum Rack on "{}"'.format(track.name)}
        pad = _pad(rack, params.get('padNote'))
        if pad is None or not list(pad.chains):
            return None, {'error': 'pad {} is empty — a pad needs a Simpler before a sample can be loaded '
                                   '(copy an existing pad first with copy_pad)'.format(params.get('padNote'))}
        for chain in pad.chains:
            for dev in chain.devices:
                if dev.class_name in ('OriginalSimpler', 'MultiSampler') or hasattr(dev, 'replace_sample'):
                    return dev, None
        return None, {'error': 'pad {} has no Simpler/Sampler'.format(params.get('padNote'))}

    name = (params.get('deviceName') or '').lower().strip()
    for dev in track.devices:
        if hasattr(dev, 'replace_sample') and (not name or dev.name.lower().strip() == name):
            return dev, None
    return None, {'error': 'no Simpler{} on "{}"'.format(' named "{}"'.format(params.get('deviceName')) if name else '', track.name)}


# ─── CLIP EDITING ─────────────────────────────────────────────────────────────

def handle_clip_edit(song, params):
    """Edit a Session clip.
    params: { trackName, slotIndex, op, ...op args }
      op = quantize        grid ('1/16'…), amount (0..1, default 1)
      op = quantize_pitch  pitch, grid, amount
      op = duplicate_loop
      op = crop
      op = set             any of: looping, loopStart, loopEnd, gain (audio),
                           pitchCoarse, pitchFine (audio), warpMode (audio),
                           launchMode, legato, velocityAmount, color, groove (name or 'none')
    """
    if song is None:
        return {'error': 'no song loaded'}
    track, err = _track(song, params)
    if err:
        return err
    clip, err = _find_clip(song, track, params.get('slotIndex'))
    if clip is None:
        return err
    op = (params.get('op') or '').lower()
    try:
        if op in ('quantize', 'quantize_pitch'):
            grid = QUANTIZE_GRID.get(str(params.get('grid', '1/16')).lower().replace(' ', ''))
            if grid is None:
                return {'error': 'grid must be one of: {}'.format(', '.join(QUANTIZE_GRID))}
            amount = float(params.get('amount', 1.0))
            amount = max(0.0, min(1.0, amount if amount <= 1 else amount / 100.0))
            if op == 'quantize':
                clip.quantize(grid, amount)
            else:
                clip.quantize_pitch(int(params.get('pitch')), grid, amount)
            return {'ok': True, 'op': op, 'grid': params.get('grid', '1/16'), 'amount': amount}
        if op == 'duplicate_loop':
            clip.duplicate_loop()
            return {'ok': True, 'op': op, 'newLength': clip.length}
        if op == 'crop':
            clip.crop()
            return {'ok': True, 'op': op, 'newLength': clip.length}
        if op == 'set':
            changed = {}
            if 'looping' in params:
                clip.looping = bool(params['looping']); changed['looping'] = clip.looping
            if 'loopStart' in params:
                clip.loop_start = float(params['loopStart']); changed['loopStart'] = clip.loop_start
            if 'loopEnd' in params:
                clip.loop_end = float(params['loopEnd']); changed['loopEnd'] = clip.loop_end
            if 'gain' in params:
                clip.gain = max(0.0, min(1.0, float(params['gain']))); changed['gain'] = clip.gain
            if 'pitchCoarse' in params:
                clip.pitch_coarse = int(params['pitchCoarse']); changed['pitchCoarse'] = clip.pitch_coarse
            if 'pitchFine' in params:
                clip.pitch_fine = float(params['pitchFine']); changed['pitchFine'] = clip.pitch_fine
            if 'warpMode' in params:
                wm = WARP_MODES.get(str(params['warpMode']).lower())
                if wm is None:
                    return {'error': 'warpMode must be one of: {}'.format(', '.join(sorted(set(WARP_MODES))))}
                clip.warp_mode = wm; changed['warpMode'] = params['warpMode']
            if 'launchMode' in params:
                lm = LAUNCH_MODES.get(str(params['launchMode']).lower())
                if lm is None:
                    return {'error': 'launchMode must be one of: trigger, gate, toggle, repeat'}
                clip.launch_mode = lm; changed['launchMode'] = params['launchMode']
            if 'legato' in params:
                clip.legato = bool(params['legato']); changed['legato'] = clip.legato
            if 'velocityAmount' in params:
                clip.velocity_amount = max(0.0, min(1.0, float(params['velocityAmount']))); changed['velocityAmount'] = clip.velocity_amount
            if 'color' in params:
                clip.color_index = int(params['color']); changed['color'] = clip.color_index
            if 'groove' in params:
                g = str(params['groove'])
                if g.lower() in ('none', '', 'off'):
                    clip.groove = None
                    changed['groove'] = None
                else:
                    groove = _find_groove(song, g)
                    if groove is None:
                        return {'error': 'groove "{}" not in the groove pool. Pool: {}'.format(
                            g, ', '.join(gr.name for gr in song.groove_pool.grooves) or '(empty — drag a groove into the pool in Live)')}
                    clip.groove = groove
                    changed['groove'] = groove.name
            if not changed:
                return {'error': 'op=set needs at least one property'}
            return {'ok': True, 'op': op, 'changed': changed}
        return {'error': 'op must be quantize, quantize_pitch, duplicate_loop, crop or set'}
    except AttributeError as e:
        return {'error': 'not supported on this clip/Live version: {}'.format(e)}
    except Exception as e:
        return {'error': 'clip_edit failed: {}'.format(e)}


def handle_copy_clip(song, params):
    """Copy a Session clip to another slot — on the same or another track
    (ClipSlot.duplicate_clip_to). Replaces the target clip only if allowReplace.
    params: { trackName, slotIndex, targetTrack, targetSlot, allowReplace }"""
    if song is None:
        return {'error': 'no song loaded'}
    src_track, err = _track(song, params)
    if err:
        return err
    dst_track, err = _track(song, params, 'targetTrack')
    if err:
        return err
    try:
        s, t = int(params.get('slotIndex')), int(params.get('targetSlot'))
        src_slot = list(src_track.clip_slots)[s]
        dst_slot = list(dst_track.clip_slots)[t]
    except (TypeError, ValueError, IndexError):
        return {'error': 'slotIndex/targetSlot out of range'}
    if not src_slot.has_clip:
        return {'error': 'source slot {} on "{}" is empty'.format(s, src_track.name)}
    if dst_slot.has_clip and not params.get('allowReplace'):
        return {'error': 'target slot {} on "{}" already has a clip — choose a free slot'.format(t, dst_track.name)}
    src_is_midi = bool(getattr(src_track, 'has_midi_input', False))
    dst_is_midi = bool(getattr(dst_track, 'has_midi_input', False))
    if src_is_midi != dst_is_midi:
        return {'error': 'cannot copy a {} clip to a {} track'.format(
            'MIDI' if src_is_midi else 'audio', 'MIDI' if dst_is_midi else 'audio')}
    try:
        src_slot.duplicate_clip_to(dst_slot)
    except Exception as e:
        return {'error': 'copy failed: {}'.format(e)}
    return {'ok': True, 'from': '{}[{}]'.format(src_track.name, s), 'to': '{}[{}]'.format(dst_track.name, t)}


# ─── GROOVES ──────────────────────────────────────────────────────────────────

def _find_groove(song, name):
    try:
        grooves = list(song.groove_pool.grooves)
    except AttributeError:
        return None
    nl = name.lower().strip()
    for g in grooves:
        if g.name.lower().strip() == nl:
            return g
    matches = [g for g in grooves if nl in g.name.lower()]
    return matches[0] if len(matches) == 1 else None


def handle_get_grooves(song, params):
    if song is None:
        return {'error': 'no song loaded'}
    try:
        grooves = list(song.groove_pool.grooves)
    except AttributeError:
        return {'error': 'groove pool requires Live 11+'}
    base_names = {v: k for k, v in GROOVE_BASE.items()}
    return {'ok': True, 'swingAmount': round(float(_safe_get(song, 'swing_amount', 0) or 0), 3), 'grooves': [{
        'name': g.name, 'base': base_names.get(g.base, g.base),
        'timing': round(g.timing_amount, 1), 'random': round(g.random_amount, 1),
        'velocity': round(g.velocity_amount, 1), 'quantization': round(g.quantization_amount, 1),
    } for g in grooves]}


def handle_set_groove(song, params):
    """params: { name, timing?, random?, velocity?, quantization?, base? }  amounts 0..100"""
    if song is None:
        return {'error': 'no song loaded'}
    g = _find_groove(song, params.get('name', ''))
    if g is None:
        return {'error': 'groove "{}" not found in the groove pool'.format(params.get('name'))}
    try:
        for key, attr in (('timing', 'timing_amount'), ('random', 'random_amount'),
                          ('velocity', 'velocity_amount'), ('quantization', 'quantization_amount')):
            if key in params and params[key] is not None:
                setattr(g, attr, float(params[key]))
        if params.get('base') is not None:
            b = GROOVE_BASE.get(str(params['base']).lower())
            if b is None:
                return {'error': 'base must be one of: {}'.format(', '.join(GROOVE_BASE))}
            g.base = b
        return {'ok': True, 'groove': g.name, 'timing': g.timing_amount, 'random': g.random_amount,
                'velocity': g.velocity_amount, 'quantization': g.quantization_amount}
    except Exception as e:
        return {'error': 'set_groove failed: {}'.format(e)}


# ─── DRUM RACK ────────────────────────────────────────────────────────────────

def handle_drum_pad(song, params):
    """Drum Rack pad operations.
    params: { trackName, rackName?, op, ... }
      op = choke      notes: [36, 38], group: 1..16 (0 = none)
      op = copy_pad   fromNote, toNote
      op = mute|solo  note, value (bool)"""
    if song is None:
        return {'error': 'no song loaded'}
    track, err = _track(song, params)
    if err:
        return err
    rack = _drum_rack(track, params.get('rackName'))
    if rack is None:
        return {'error': 'no Drum Rack on "{}"'.format(track.name)}
    op = (params.get('op') or '').lower()
    try:
        if op == 'choke':
            group = int(params.get('group', 1))
            done, missing = [], []
            for n in params.get('notes') or []:
                pad = _pad(rack, n)
                chains = list(pad.chains) if pad else []
                if not chains:
                    missing.append(n)
                    continue
                for ch in chains:
                    ch.choke_group = group
                done.append(int(n))
            if not done:
                return {'error': 'none of the pads {} have content'.format(params.get('notes'))}
            return {'ok': True, 'group': group, 'pads': done, 'emptyPadsSkipped': missing}
        if op == 'copy_pad':
            src, dst = int(params.get('fromNote')), int(params.get('toNote'))
            rack.copy_pad(src, dst)
            return {'ok': True, 'copied': '{} → {}'.format(src, dst)}
        if op in ('mute', 'solo'):
            pad = _pad(rack, params.get('note'))
            if pad is None:
                return {'error': 'pad {} not found'.format(params.get('note'))}
            setattr(pad, op, bool(params.get('value', True)))
            return {'ok': True, 'note': pad.note, op: getattr(pad, op)}
        return {'error': 'op must be choke, copy_pad, mute or solo'}
    except AttributeError as e:
        return {'error': 'not supported on this Live version: {}'.format(e)}
    except Exception as e:
        return {'error': 'drum_pad failed: {}'.format(e)}


# ─── RACK MACRO VARIATIONS ────────────────────────────────────────────────────

def handle_rack_variation(song, params):
    """params: { trackName, deviceName, op: store|recall|delete|randomize|list, index? }"""
    if song is None:
        return {'error': 'no song loaded'}
    track, err = _track(song, params)
    if err:
        return err
    name = (params.get('deviceName') or '').lower().strip()
    rack = None
    for d in track.devices:
        if getattr(d, 'can_have_chains', False) and (not name or d.name.lower().strip() == name):
            rack = d
            break
    if rack is None:
        return {'error': 'no Rack{} on "{}"'.format(' named "{}"'.format(params.get('deviceName')) if name else '', track.name)}
    op = (params.get('op') or '').lower()
    try:
        if params.get('index') is not None and op in ('recall', 'delete'):
            rack.selected_variation_index = int(params['index'])
        if op == 'store':
            rack.store_variation()
        elif op == 'recall':
            rack.recall_selected_variation()
        elif op == 'delete':
            rack.delete_selected_variation()
        elif op == 'randomize':
            rack.randomize_macros()
        elif op != 'list':
            return {'error': 'op must be store, recall, delete, randomize or list'}
        return {'ok': True, 'rack': rack.name, 'op': op, 'variationCount': rack.variation_count,
                'selected': rack.selected_variation_index,
                'hasMacroMappings': bool(_safe_get(rack, 'has_macro_mappings', False))}
    except AttributeError as e:
        return {'error': 'macro variations require Live 11+: {}'.format(e)}
    except Exception as e:
        return {'error': 'rack_variation failed: {}'.format(e)}


# ─── SIMPLER / SAMPLES ────────────────────────────────────────────────────────

def handle_simpler(song, params):
    """Simpler operations — on a Simpler on the track (deviceName) or inside a
    Drum Rack pad (padNote).
    params: { trackName, deviceName? | padNote?, rackName?, op, ... }
      op = load_sample   path (absolute file path)
      op = reverse | crop | warp_double | warp_half
      op = warp_as       beats
      op = set           playbackMode (classic|one-shot|slicing), voices, retrigger"""
    if song is None:
        return {'error': 'no song loaded'}
    track, err = _track(song, params)
    if err:
        return err
    dev, err = _find_simpler(track, params)
    if err:
        return err
    op = (params.get('op') or '').lower()
    try:
        if op == 'load_sample':
            import os
            path = params.get('path') or ''
            if not os.path.isabs(path) or not os.path.exists(path):
                return {'error': 'sample file not found: {}'.format(path)}
            dev.replace_sample(path)
            return {'ok': True, 'device': dev.name, 'loaded': os.path.basename(path)}
        if op in ('reverse', 'crop', 'warp_double', 'warp_half'):
            getattr(dev, op)()
            return {'ok': True, 'device': dev.name, 'op': op}
        if op == 'warp_as':
            dev.warp_as(int(params.get('beats')))
            return {'ok': True, 'device': dev.name, 'op': op, 'beats': int(params.get('beats'))}
        if op == 'set':
            changed = {}
            if params.get('playbackMode') is not None:
                pm = {'classic': 0, 'one-shot': 1, 'oneshot': 1, 'slicing': 2}.get(str(params['playbackMode']).lower())
                if pm is None:
                    return {'error': 'playbackMode must be classic, one-shot or slicing'}
                dev.playback_mode = pm; changed['playbackMode'] = params['playbackMode']
            if params.get('voices') is not None:
                dev.voices = int(params['voices']); changed['voices'] = dev.voices
            if params.get('retrigger') is not None:
                dev.retrigger = bool(params['retrigger']); changed['retrigger'] = dev.retrigger
            if not changed:
                return {'error': 'op=set needs playbackMode, voices or retrigger'}
            return {'ok': True, 'device': dev.name, 'changed': changed}
        return {'error': 'op must be load_sample, reverse, crop, warp_as, warp_double, warp_half or set'}
    except AttributeError as e:
        return {'error': 'not supported on this Live version/device: {}'.format(e)}
    except Exception as e:
        return {'error': 'simpler failed: {}'.format(e)}


def handle_create_audio_clip(song, params):
    """Audio clip from a file — in a Session slot (slotIndex) or in the
    Arrangement (beat). params: { trackName, path, slotIndex? | beat? }"""
    if song is None:
        return {'error': 'no song loaded'}
    import os
    track, err = _track(song, params)
    if err:
        return err
    if getattr(track, 'has_midi_input', False):
        return {'error': '"{}" is a MIDI track — audio clips need an audio track'.format(track.name)}
    path = params.get('path') or ''
    if not os.path.isabs(path) or not os.path.exists(path):
        return {'error': 'audio file not found: {}'.format(path)}
    try:
        if params.get('beat') is not None:
            track.create_audio_clip(path, float(params['beat']))
            return {'ok': True, 'track': track.name, 'arrangementBeat': float(params['beat']), 'file': os.path.basename(path)}
        slot_idx = int(params.get('slotIndex'))
        slot = list(track.clip_slots)[slot_idx]
        if slot.has_clip:
            return {'error': 'slot {} on "{}" already has a clip'.format(slot_idx, track.name)}
        slot.create_audio_clip(path)
        return {'ok': True, 'track': track.name, 'slotIndex': slot_idx, 'file': os.path.basename(path)}
    except AttributeError:
        return {'error': 'creating audio clips from files requires Live 12'}
    except Exception as e:
        return {'error': 'create_audio_clip failed: {}'.format(e)}


# ─── SONG-LEVEL ───────────────────────────────────────────────────────────────

def handle_set_scale(song, params):
    """Live's global scale. params: { root ('C'…'B' or 0-11), scale (name), enabled (bool) }"""
    if song is None:
        return {'error': 'no song loaded'}
    try:
        if params.get('root') is not None:
            r = params['root']
            if isinstance(r, str) and not r.strip().isdigit():
                s = r.strip()
                rn = s[0].upper() + s[1:].lower()          # 'bb' → 'Bb', 'c#' → 'C#'
                rn = {'Db': 'C#', 'Eb': 'D#', 'Gb': 'F#', 'Ab': 'G#', 'Bb': 'A#'}.get(rn, rn)
                if rn not in NOTE_NAMES:
                    return {'error': 'root must be a note name (C, C#, Db…) or 0-11'}
                song.root_note = NOTE_NAMES.index(rn)
            else:
                song.root_note = int(r) % 12
        if params.get('scale'):
            song.scale_name = str(params['scale'])
        if params.get('enabled') is not None:
            song.scale_mode = bool(params['enabled'])
        return {'ok': True, 'root': NOTE_NAMES[song.root_note], 'scale': song.scale_name,
                'enabled': bool(_safe_get(song, 'scale_mode', False))}
    except AttributeError:
        return {'error': 'Live scale settings require Live 12'}
    except Exception as e:
        return {'error': 'set_scale failed ({}). Scale names: {}'.format(e, SCALES_HINT)}


def handle_capture_midi(song, params):
    """Capture recently played MIDI into a clip. params: { destination: session|arrangement|auto }"""
    if song is None:
        return {'error': 'no song loaded'}
    dest = {'auto': 0, 'session': 1, 'arrangement': 2}.get(str(params.get('destination', 'session')).lower(), 1)
    try:
        if not getattr(song, 'can_capture_midi', True):
            return {'error': 'nothing to capture — play something on an armed or monitored MIDI track first'}
        song.capture_midi(dest)
        return {'ok': True, 'destination': ['auto', 'session', 'arrangement'][dest]}
    except AttributeError:
        return {'error': 'Capture MIDI requires Live 11+'}
    except Exception as e:
        return {'error': 'capture_midi failed: {}'.format(e)}


# ─── LEVEL METERING ───────────────────────────────────────────────────────────
#
# Sampling happens in Addie.update_display (main thread, every tick) while a
# measurement window is open; these helpers hold the state.

_meter_state = {'active': False, 'until': 0.0, 'stats': {}, 'ticks': 0, 'seconds': 0.0}


def meter_start(song, params):
    import time
    seconds = max(1.0, min(30.0, float(params.get('seconds', 8))))
    _meter_state.update({'active': True, 'until': time.time() + seconds, 'stats': {},
                         'ticks': 0, 'seconds': seconds, 'wasPlaying': bool(song.is_playing)})
    return {'ok': True, 'seconds': seconds, 'playing': bool(song.is_playing)}


def meter_tick(song):
    """Called every display tick. Records peak and mean of each track's meters."""
    import time
    st = _meter_state
    if not st['active']:
        return
    if time.time() >= st['until']:
        st['active'] = False
        return
    st['ticks'] += 1
    for (track, t_type) in _all_tracks(song):
        try:
            if t_type == 'master' or getattr(track, 'has_audio_output', True):
                l = float(track.output_meter_left)
                r = float(track.output_meter_right)
            else:
                l = r = float(track.output_meter_level)
        except Exception:
            continue
        s = st['stats'].setdefault(track.name, {'type': t_type, 'peak': 0.0, 'sum': 0.0, 'n': 0,
                                               'peakL': 0.0, 'peakR': 0.0, 'clipTicks': 0})
        v = max(l, r)
        s['peak'] = max(s['peak'], v)
        s['peakL'] = max(s['peakL'], l)
        s['peakR'] = max(s['peakR'], r)
        s['sum'] += v
        s['n'] += 1
        if v >= 0.999:
            s['clipTicks'] += 1


def meter_result(song, params):
    import time, math
    st = _meter_state
    if st['active']:
        return {'ok': False, 'pending': True, 'remaining': round(st['until'] - time.time(), 1)}

    def db(x):
        return round(20 * math.log10(x), 1) if x > 1e-6 else None

    tracks = []
    for name, s in st['stats'].items():
        mean = s['sum'] / s['n'] if s['n'] else 0.0
        tracks.append({'name': name, 'type': s['type'],
                       'peak': round(s['peak'], 3), 'mean': round(mean, 3),
                       'peakDb': db(s['peak']), 'meanDb': db(mean),
                       'balanceLR': round(s['peakL'] - s['peakR'], 3), 'clipTicks': s['clipTicks']})
    tracks.sort(key=lambda t: -t['peak'])
    silent = all(t['peak'] < 0.001 for t in tracks)
    return {'ok': True, 'seconds': st['seconds'], 'samples': st['ticks'], 'playing': bool(song.is_playing),
            'silent': silent, 'tracks': tracks,
            'note': 'Meter values are Live meter readings (0..1); dB figures assume a linear scale and are approximate.'}
