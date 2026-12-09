"""Bridge tests with fake Live objects. Run: python -m unittest discover tests/python"""
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', '..'))
from control_surface import handlers as h            # noqa: E402
from control_surface import handlers_creative as hc  # noqa: E402


class EnvAttack:
    """Envelope time: raw 0..1 → 0.1 ms .. 20 s, displayed in ms then s."""
    min, max, is_quantized = 0.0, 1.0, False
    value = 0.0
    def str_for_value(self, v):
        ms = 0.1 * (200000 ** v)
        return '{:.2f} ms'.format(ms) if ms < 1000 else '{:.2f} s'.format(ms / 1000)


class GlueRelease:
    min, max, is_quantized = 0.0, 1.0, False
    def str_for_value(self, v):
        return 'A' if v > 0.97 else '{:.1f}'.format(0.1 + v * 1.1)


class Chain:
    def __init__(self, devices=None):
        self.devices = devices or []
        self.choke_group = 0


class Pad:
    def __init__(self, note, filled=True, simpler=None):
        self.note, self.mute, self.solo = note, False, False
        self.chains = [Chain([simpler] if simpler else [])] if filled else []


class Simpler:
    class_name = 'OriginalSimpler'
    name = 'Simpler'
    def __init__(self):
        self.loaded = None
        self.reversed = False
    def replace_sample(self, path):
        self.loaded = path
    def reverse(self):
        self.reversed = True


class DrumRack:
    can_have_drum_pads = True
    can_have_chains = True
    name = 'Drum Rack'
    def __init__(self, pads):
        self.drum_pads = pads


class Track:
    def __init__(self, name, devices, midi=True):
        self.name, self.devices, self.has_midi_input = name, devices, midi
        self.clip_slots = []


class Song:
    def __init__(self, tracks):
        self.tracks, self.return_tracks = tracks, []
        self.master_track = Track('Main', [], midi=False)
        self.root_note, self.scale_name, self.scale_mode = 0, 'Major', False
        self.is_playing = True


class Units(unittest.TestCase):
    def test_mixed_ms_and_s(self):
        p = EnvAttack()
        for target, expect in (('400 ms', '400'), ('0.4 s', '400'), ('1.5 s', '1.50 s'), ('20 ms', '20.00 ms')):
            _, disp = h._display_to_raw(p, target)
            self.assertIn(expect, disp, target)

    def test_label_auto(self):
        r = GlueRelease()
        self.assertEqual(r.str_for_value(h._match_display_label(r, 'A')), 'A')
        self.assertEqual(r.str_for_value(h._match_display_label(r, 'Auto')), 'A')

    def test_return_letter(self):
        self.assertEqual(h._strip_return_letter('C-C-Room'), 'room')


class Creative(unittest.TestCase):
    def setUp(self):
        self.simpler = Simpler()
        self.rack = DrumRack([Pad(36, simpler=self.simpler), Pad(49), Pad(50), Pad(60, filled=False)])
        self.song = Song([Track('Drum Kit', [self.rack])])

    def test_choke_group(self):
        r = hc.handle_drum_pad(self.song, {'trackName': 'Drum Kit', 'op': 'choke', 'notes': [49, 50, 60], 'group': 1})
        self.assertTrue(r['ok'], r)
        self.assertEqual(r['pads'], [49, 50])
        self.assertEqual(r['emptyPadsSkipped'], [60])
        self.assertEqual(self.rack.drum_pads[1].chains[0].choke_group, 1)

    def test_load_sample_into_pad(self):
        with tempfile.NamedTemporaryFile(suffix='.wav', delete=False) as f:
            path = f.name
        try:
            r = hc.handle_simpler(self.song, {'trackName': 'Drum Kit', 'padNote': 36, 'op': 'load_sample', 'path': path})
            self.assertTrue(r['ok'], r)
            self.assertEqual(self.simpler.loaded, path)
            r = hc.handle_simpler(self.song, {'trackName': 'Drum Kit', 'padNote': 60, 'op': 'reverse'})
            self.assertIn('error', r)
        finally:
            os.unlink(path)

    def test_scale(self):
        r = hc.handle_set_scale(self.song, {'root': 'Eb', 'scale': 'Minor', 'enabled': True})
        self.assertEqual((r['root'], r['scale'], r['enabled']), ('D#', 'Minor', True))
        r = hc.handle_set_scale(self.song, {'root': 'bb'})
        self.assertEqual(r['root'], 'A#')


if __name__ == '__main__':
    unittest.main()
