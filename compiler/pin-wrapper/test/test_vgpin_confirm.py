#!/usr/bin/env python3
"""Tests for vgpin-confirm, and for VG_PIN_CONFIRM=1 in vgpin-cc.

    python3 compiler/pin-wrapper/test/test_vgpin_confirm.py

(run as a file, like the two beside it).

confirm_fakes.py stands in for the compiler, both plugins and objdump, so these
show what the program concludes from objects of known content. That the real
plugins and compilers give such objects is run separately
(../scripts/run-confirm-cells.sh).

POSIX only, as in test_vgpin_cc.py.
"""

import importlib.machinery
import importlib.util
import json
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from confirm_fakes import CONFIRM, ConfirmLab, assemble, elf  # noqa: E402
from vgpin_fakes import sha256_file  # noqa: E402

loader = importlib.machinery.SourceFileLoader('vgpin_confirm', CONFIRM)
vc = importlib.util.module_from_spec(importlib.util.spec_from_loader('vgpin_confirm', loader))
loader.exec_module(vc)

POSIX = os.name == 'posix'
COMPILE = ['-O2', '-c', 't.c', '-o', 't.o']


@unittest.skipUnless(POSIX, 'the wrapper and its fakes are POSIX programs')
class Base(unittest.TestCase):
    family = 'clang'

    def setUp(self):
        self.lab = ConfirmLab(self.family)
        self.addCleanup(self.lab.close)

    def source(self, text):
        self.lab.write('t.c', text)

    def confirm(self, text, rc, options=(), args=COMPILE, **kw):
        """(verdicts, report, stderr)"""
        self.source(text)
        report = os.path.join(self.lab.root, 'report.json')
        r = self.lab.confirm(args, ['--report', report, *options], **kw)
        self.assertEqual(r.returncode, rc, r.stderr)
        doc = None
        if os.path.exists(report):
            with open(report, encoding='utf-8') as f:
                doc = json.load(f)
        return [s['verdict'] for s in doc['sites']] if doc else None, doc, r.stderr


class Verdicts(Base):
    def test_every_wipe_there_is_exit_0(self):
        verdicts, doc, err = self.confirm('f: call:use wipe:32\ng: sized\n', 0)
        self.assertEqual(verdicts, ['confirmed', 'confirmed'])
        self.assertEqual(doc['sites'][0]['zeroBytes'], 32)
        self.assertEqual(doc['sites'][0]['functions'], {'f': [32, 0]})
        self.assertEqual(doc['sites'][1]['zeroWritesOfUnknownSize'], 1)
        self.assertEqual(doc['control'], 'held')
        self.assertEqual(err, '')

    def test_a_wipe_that_is_not_there_is_named_and_exit_3(self):
        verdicts, _, err = self.confirm('f: call:use wipe:32\ng: call:use wipe:32/0\n', 3)
        self.assertEqual(verdicts, ['confirmed', 'no-trace-in-object'])
        self.assertIn('t.c: pinned[1] in g: no-trace-in-object', err)

    def test_a_difference_that_is_no_zero_does_not_confirm(self):
        verdicts, _, _ = self.confirm('f: wipe:16/nop\n', 3)
        self.assertEqual(verdicts, ['no-zero-write'])

    def test_fewer_bytes_than_the_wipe_clears_do_not_confirm(self):
        self.assertEqual(self.confirm('f: wipe:32/24\n', 3)[0], ['too-few'])
        self.assertEqual(self.confirm('f: wipe:32/32\n', 0)[0], ['confirmed'])
        # And one store in a loop is more bytes than one round of it shows.
        self.assertEqual(self.confirm('f: wipe:32/~\n', 3)[0], ['size-unread'])

    def test_a_zero_the_function_writes_anyway_is_not_counted_for_the_wipe(self):
        verdicts, doc, _ = self.confirm('f: zero:64 call:use wipe:32/0\n', 3)
        self.assertEqual(verdicts, ['no-trace-in-object'])
        verdicts, doc, _ = self.confirm('f: zero:64 call:use wipe:32\n', 0)
        self.assertEqual(doc['sites'][0]['zeroBytes'], 32)

    def test_a_wipe_of_length_0_has_nothing_to_show(self):
        self.assertEqual(self.confirm('f: wipe:0\n', 0)[0], ['writes-nothing'])

    def test_a_fill_that_is_not_a_constant_is_its_own_class(self):
        verdicts, doc, _ = self.confirm('f: fill:16 wipe:8\n', 0)
        self.assertEqual(verdicts, ['confirmed', 'variable-fill'])
        self.assertIn('the object has its write', doc['sites'][1]['why'])

    def test_a_write_that_was_volatile_already_is_the_sources_own(self):
        verdicts, doc, _ = self.confirm('f: call:use volatile:32/0 wipe:32\n', 0)
        self.assertEqual((verdicts, doc['sites'][0]['ask']), (['confirmed'], 'pinned:1:f'))

    def test_only_such_fills_is_a_unit_with_nothing_to_confirm(self):
        verdicts, doc, _ = self.confirm('f: fill:16\n', 0)
        self.assertEqual((verdicts, doc['control']), (['variable-fill'], None))
        self.assertEqual(len(self.lab.compiles()), 1)

    def test_nothing_repaired_is_exit_0_and_one_compile(self):
        self.assertEqual(self.confirm('f: call:use\n', 0)[0], [])
        self.assertEqual(len(self.lab.compiles()), 1)

    def test_one_that_no_function_has_is_no_failure(self):
        # An unused static helper, or a branch the optimiser proves dead.
        verdicts, _, err = self.confirm('f: call:use wipe:32\ng: call:use wipe:32/-\n', 0, ['--verbose'])
        self.assertEqual(verdicts, ['confirmed', 'no-place'])
        self.assertIn('pinned[1] in g: no-place: the compiler has put it in no function', err)
        # Where the object does differ without it, that is not what happened.
        self.assertEqual(self.confirm('g: call:use wipe:32/-nop\n', 3)[0], ['no-zero-write'])
        self.assertEqual(self.confirm('g: call:use wipe:32/-32\n', 3)[0], ['unclear'])

    def test_what_the_record_counts_as_left_alone_is_exit_3(self):
        unhandled = dict.fromkeys(('libcallMemset', 'memsetChk'), 0)
        self.lab.set(WipePin={'unhandled': dict(unhandled, libcallMemset=1)},
                     WipeKnockout={'unhandled': dict(unhandled, libcallMemset=1)})
        verdicts, _, err = self.confirm('f: wipe:32\n', 3)
        self.assertEqual(verdicts, ['confirmed'])
        self.assertIn('libcallMemset=1', err)


class WhatBlocks(Base):
    """Each verdict that stops a build, from a unit to the object that is gone."""
    UNITS = {
        'no-trace-in-object': 'f: call:use wipe:32/0\n',
        'no-zero-write': 'f: wipe:32/nop\n',
        'too-few': 'f: wipe:32/24\n',
        'size-unread': 'f: wipe:32/?\n',
        'unclear': 'f: wipe:32 instead:40\n',
        'not-everywhere': 'f: call:use wipe:32@h\ng: call:use wipe:32/0@h\n',
        'call-gone': 'h: wipe:32\nf: call:use gone:h\n',
        'undecided': 'f: wipe:32\n',
    }

    def test_alone_and_behind_the_compiler(self):
        for verdict, text in self.UNITS.items():
            with self.subTest(verdict):
                self.lab.set(knockout_fault='unmatched' if verdict == 'undecided' else None)
                self.assertEqual(self.confirm(text, 3)[0], [verdict])
                for name in ('t.o', 't.o.vgpin-rejected'):
                    if self.lab.exists(name):
                        os.remove(os.path.join(self.lab.work, name))
                r = self.lab.run(COMPILE, self.lab.cc, {'VG_PIN_CONFIRM': '1'})
                self.assertEqual(r.returncode, 3, r.stderr)
                self.assertIn(f': {verdict}: ', r.stderr)
                self.assertEqual((self.lab.exists('t.o'), self.lab.exists('t.o.vgpin-rejected')), (False, True))

    def test_in_each_list_of_the_record(self):
        for step, name in (('wipe', 'pinned'), ('bzero', 'barrierCalls'), ('copy', 'zeroCopy'), ('loop', 'bufferBarriers')):
            with self.subTest(name):
                self.assertEqual(self.confirm(f'f: call:use {step}:32\n', 0)[0], ['confirmed'])
                verdicts, _, err = self.confirm(f'f: call:use {step}:32 {step}:32/0\n', 3)
                self.assertEqual(verdicts, ['confirmed', 'no-trace-in-object'])
                self.assertIn(f't.c: {name}[1] in f: no-trace-in-object', err)


class AHelperWithSeveralCallers(Base):
    """One entry of the record, and a copy of its write in every function it was
    inlined to."""

    def test_all_of_them_have_it(self):
        verdicts, doc, _ = self.confirm('one: call:use wipe:32@h\ntwo: wipe:32@h\nthree: call:use wipe:32@h wipe:32@h\n', 0)
        self.assertEqual(verdicts, ['confirmed'])
        self.assertEqual(doc['sites'][0]['places'], {'one': 1, 'two': 1, 'three': 2})

    def test_one_that_lost_it_is_named(self):
        for lost in ('/0', '/24', '/nop'):
            with self.subTest(lost):
                verdicts, _, err = self.confirm(f'one: call:use wipe:32@h\ntwo: call:use wipe:32{lost}@h\nthree: wipe:32@h\n', 3)
                self.assertEqual(verdicts, ['not-everywhere'])
                self.assertIn('pinned[0] in h: not-everywhere: in two it clears 32 bytes', err)

    def test_one_of_two_copies_in_a_function(self):
        verdicts, _, err = self.confirm('one: call:use wipe:32@h call:use wipe:32/0@h\n', 3)
        self.assertEqual(verdicts, ['not-everywhere'])
        self.assertIn('in one it clears 64 bytes', err)

    def test_a_caller_no_way_leads_to_does_not_count(self):
        self.assertEqual(self.confirm('one: call:use wipe:32@h\ntwo: call:use wipe:32/-@h\n', 0)[0], ['confirmed'])

    def test_a_length_that_is_known_in_the_caller_only(self):
        # scrub(p, n): the record has no length, and each copy has its own.
        self.assertEqual(self.confirm('one: sized:@h\ntwo: sized:@h\n', 0)[0], ['confirmed'])
        verdicts, _, err = self.confirm('one: sized:/32@h\ntwo: sized:/0@h\n', 3)
        self.assertEqual(verdicts, ['not-everywhere'])
        self.assertIn('in two it clears 1 write(s) of a length known at run time', err)

    def test_copies_that_share_their_code(self):
        # Two ways out, a wipe on each, and one write before the common return.
        two = 'f: call:one to:A call:two wipe:32/0@h to:E A: call:three wipe:32/0@h '
        self.assertEqual(self.confirm(two + 'E: wipe:32/-32@h\n', 0)[0], ['confirmed'])
        # Here the way that jumps to E does not pass it.
        self.assertEqual(self.confirm(two + 'wipe:32/-32@h E:\n', 3)[0], ['not-everywhere'])

    def test_twice_on_one_way_is_not_once_on_each(self):
        # As above, and in the marked unit the write is behind E, which both ways pass.
        # A compiler that peels a loop leaves a wipe in it there twice.
        two = 'f: call:one to:A call:two wipe:32/-32@h {}to:E A: call:three {}E: wipe:32/+32@h\n'
        once = 'wipe:32/-32@h '
        self.assertEqual(self.confirm(two.format('', once), 0)[0], ['confirmed'])
        verdicts, _, err = self.confirm(two.format(once, ''), 3)
        self.assertEqual(verdicts, ['not-everywhere'])
        self.assertIn('in f it clears 32 bytes or more on every way out from its start, and the object writes only 0', err)


class ALoop(Base):
    """Entries of bufferBarriers: the loop may clear less than the buffer, so what is
    asked for is a write of that many bytes, one of unknown size, or a loop."""

    def test_what_the_compiler_makes_of_one(self):
        for code, verdict in (('31', 'confirmed'), ('?', 'confirmed'), ('~', 'confirmed'), ('8', 'not-everywhere'),
                              ('24', 'not-everywhere'), ('nop', 'no-zero-write'), ('0', 'no-trace-in-object')):
            with self.subTest(code):
                self.assertEqual(self.confirm(f'f: call:use loop:31/{code}\n', 0 if verdict == 'confirmed' else 3)[0], [verdict])

    def test_of_two_places_each_has_to_have_it(self):
        self.assertEqual(self.confirm('f: call:use loop:31/~@h call:use loop:31/~@h\n', 0)[0], ['confirmed'])
        verdicts, _, err = self.confirm('f: call:use loop:31@h call:use loop:31/0@h\n', 3)
        self.assertEqual(verdicts, ['not-everywhere'])
        self.assertIn('in f it clears up to 62 bytes in a loop', err)

    def test_one_that_may_run_no_round_is_not_asked_for_on_every_way(self):
        # The mark is where the loop is entered, and a way leads around the loop.
        self.assertEqual(self.confirm('f: call:use loop:31/0@h to:E loop:31/-~@h E:\n', 0)[0], ['confirmed'])

    def test_a_loop_where_the_marked_unit_has_none(self):
        for code in '~?':
            with self.subTest(code):
                self.assertEqual(self.confirm(f'f: call:use loop:31/+31@h loop:31/-{code}@h\n', 0)[0], ['confirmed'])


class CallsOfAHelper(Base):
    """A helper that stays a function has its write in one place. The compiler may
    find that it only clears its argument, and delete the calls."""

    def test_a_call_that_is_gone_is_named(self):
        verdicts, _, err = self.confirm('h: wipe:32\ng: call:use call:h\nf: call:use gone:h\n', 3)
        self.assertEqual(verdicts, ['call-gone'])
        self.assertIn('pinned[0] in h: call-gone: f calls h, which leads to it, at 1 place(s), and in the object at 0', err)
        self.assertEqual(self.confirm('h: wipe:32\ng: call:use call:h\nf: call:use call:h\n', 0)[0], ['confirmed'])

    def test_and_one_further_up(self):
        verdicts, _, err = self.confirm('h: wipe:32\nmiddle: call:h\nf: call:use gone:middle\n', 3)
        self.assertEqual(verdicts, ['call-gone'])
        self.assertIn('f calls middle, which leads to it', err)

    def test_one_of_two_calls_in_a_function(self):
        self.assertEqual(self.confirm('h: wipe:32\nf: call:h call:use gone:h\n', 3)[0], ['call-gone'])

    def test_a_copy_where_the_marked_unit_has_a_call(self):
        self.assertEqual(self.confirm('h: wipe:32\nf: call:use inline:32@h\n', 0)[0], ['confirmed'])
        for lost in ('0', '24'):
            with self.subTest(lost):
                self.assertEqual(self.confirm(f'h: wipe:32\nf: call:use inline:32/{lost}@h\n', 3)[0], ['call-gone'])

    def test_a_helper_that_only_the_marks_kept_from_being_inlined(self):
        # Its marks count where it is called.
        verdicts, doc, _ = self.confirm('+h: wipe:32\nf: call:use inline:32@h\ng: inline:32@h inline:32@h\n', 0)
        self.assertEqual((verdicts, doc['sites'][0]['places']), (['confirmed'], {'f': 1, 'g': 2}))
        verdicts, _, err = self.confirm('+h: wipe:32\nf: call:use inline:32@h\ng: inline:32@h inline:32/0@h\n', 3)
        self.assertEqual(verdicts, ['not-everywhere'])
        self.assertIn('in g it clears 64 bytes', err)
        # Through a second one like it, and with nothing that calls it.
        two = '+h: wipe:32\n+m: call:h\ng: wipe:32@h\nf: call:use gone:m '
        self.assertEqual(self.confirm(two + 'wipe:32/-32@h\n', 0)[0], ['confirmed'])
        self.assertIn('in f it clears', self.confirm(two + '\n', 3)[2])
        self.assertEqual(self.confirm('+h: wipe:32\ng: wipe:32@h\n', 3)[0], ['not-everywhere'])
        # And a call made through one is the caller's.
        two = 'h: wipe:32\n+m: call:h\nf: call:use gone:m '
        self.assertEqual(self.confirm(two + 'moved:h\n', 0)[0], ['confirmed'])
        self.assertIn('f calls h, which leads to it, at 1', self.confirm(two + '\n', 3)[2])

    def test_calls_that_became_one(self):
        two = 'h: wipe:32\nf: call:one to:A call:two gone:h to:E A: call:three gone:h '
        self.assertEqual(self.confirm(two + 'E: moved:h\n', 0)[0], ['confirmed'])
        self.assertEqual(self.confirm(two + 'moved:h E:\n', 3)[0], ['call-gone'])

    def test_a_call_of_something_else_may_go(self):
        self.assertEqual(self.confirm('h: wipe:32\nk: zero:8\nf: call:h gone:k\n', 0)[0], ['confirmed'])
        self.assertEqual(self.confirm('h: wipe:0\nf: gone:h\n', 0)[0], ['writes-nothing'])


class SharedCode(Base):
    # Three ways out that share one wipe: what clang makes of `if (e) { wipe;
    # return; }` twice and a wipe at the end.
    THREE = 'f: call:one to:END call:two to:END call:use END: wipe:32\n'

    def way(self, repaired, without, length=32):
        """The verdict for a wipe whose removal turns `repaired` into `without`."""
        objects = []
        for text in (repaired, without):
            data, _ = assemble(text, {}, 'clang', None)
            path = os.path.join(self.lab.root, f'{len(objects)}.o')
            with open(path, 'wb') as f:
                f.write(data)
            objects.append((path, vc.Object(path)))
        (a, oa), (b, ob) = objects
        reader = vc.Reader(os.path.join(self.lab.bin, 'objdump'))
        return reader.verdict(length, 'zero', a, oa, b, ob)[:2]

    def test_one_of_three_that_share_a_wipe_is_seen_on_its_way_out(self):
        verdict, why = self.way(self.THREE, 'f: call:one to:OUT call:two to:END call:use END: wipe:32 OUT:\n')
        self.assertEqual(verdict, 'confirmed')
        self.assertIn('way out', why)

    def test_and_when_the_copy_left_is_split_in_two(self):
        self.assertEqual(self.way(self.THREE, 'f: call:one to:A call:two to:B call:use to:OUT A: wipe:32 to:OUT '
                                              'B: wipe:32 OUT:\n')[0], 'confirmed')

    def test_a_way_out_that_never_had_the_wipe_shows_nothing(self):
        # The code differs, the zeros do not, and no way out lost any.
        self.assertEqual(self.way('f: call:one to:OUT call:use wipe:32/nop wipe:32 OUT:\n',
                                  'f: call:one to:OUT call:use wipe:32 OUT:\n')[0], 'no-zero-write')

    def test_a_shorter_wipe_on_the_way_does_not_confirm_a_longer_one(self):
        self.assertEqual(self.way('f: call:one to:END call:use END: wipe:16\n',
                                  'f: call:one to:OUT call:use wipe:16 OUT:\n')[0], 'no-zero-write')

    def test_more_zeros_without_the_wipe_is_unclear(self):
        self.assertEqual(self.way('f: call:use wipe:32\n', 'f: call:use wipe:32 wipe:32\n')[0], 'unclear')
        # One of a size nobody knows is there instead, and it may write them all.
        self.assertEqual(self.way('f: call:one to:OUT wipe:40 OUT:\n', 'f: call:one to:OUT sized OUT:\n')[0], 'unclear')


class NothingDecided(Base):
    def undecided(self, needle, text='f: wipe:32\n', **kw):
        verdicts, doc, err = self.confirm(text, 3, **kw)
        self.assertIn(needle, err)
        self.assertNotIn('confirmed', verdicts)
        return doc

    def test_the_control_not_holding_decides_nothing(self):
        self.lab.set('no-control')
        doc = self.undecided('the control does not hold')
        self.assertEqual(doc['control'], 'failed')

    def test_a_knockout_build_that_makes_other_code_decides_nothing(self):
        self.lab.set(knockout_fault='drift')
        self.undecided('gives other code')

    def test_a_knockout_build_that_finds_other_repairs_decides_nothing(self):
        self.lab.set(knockout_fault='other')
        self.undecided('does not find the same repairs')
        self.assertEqual(len(self.lab.compiles()), 2)  # the first compile of that build says so

    def test_a_knockout_that_took_nothing_out_is_not_the_wipe_being_absent(self):
        self.lab.set(knockout_fault='unmatched')
        doc = self.undecided('did not take out this one write')
        self.assertEqual([s['verdict'] for s in doc['sites']], ['undecided'])

    def test_a_knockout_that_took_out_another_repair_decides_nothing(self):
        # Without this both would be confirmed: the first is there.
        self.lab.set(knockout_fault='first')
        verdicts, _, err = self.confirm('f: call:use wipe:32 wipe:32/0\n', 3)
        self.assertEqual(verdicts, ['confirmed', 'undecided'])
        self.assertIn('pinned[1] in f: undecided: the knockout plugin did not take out this one write', err)

    def test_nor_one_that_took_out_something_of_another_length(self):
        for fault in ('part', 'length'):
            with self.subTest(fault):
                self.lab.set(knockout_fault=fault)
                self.undecided('did not take out this one write')
        self.lab.set(knockout_fault='part-control')
        self.undecided('the control does not hold: the knockout plugin did not take out the wipe in vgpin_control_fixed')

    def test_a_write_the_marked_unit_has_no_mark_for_decides_nothing(self):
        self.lab.set(knockout_fault='unmarked')
        self.undecided('could not say where this write is')

    def test_a_marked_unit_without_a_function_of_the_object_decides_nothing(self):
        self.lab.set(knockout_fault='fewer')
        self.undecided('has other functions', 'f: wipe:32\ng: call:use\n')

    def test_a_marked_unit_with_the_functions_in_another_order_is_the_same_unit(self):
        # gcc-13 on secp256k1.c: a mark moves one of its 175 functions two places.
        self.lab.set(knockout_fault='order')
        self.assertEqual(self.confirm('f: wipe:32\ng: call:use\nh: call:use wipe:16\n', 0)[0], ['confirmed'] * 2)
        self.assertEqual(self.confirm('f: wipe:32\ng: call:use\nh: call:use wipe:16/0\n', 3)[0],
                         ['confirmed', 'no-trace-in-object'])

    def test_the_control_needs_its_marks_read_too(self):
        self.lab.set(knockout_fault='blind')
        doc = self.undecided('the control does not hold: the mark of the wipe in vgpin_control_fixed was not read')
        self.assertEqual(doc['control'], 'failed')

    def test_objects_it_does_not_read(self):
        for fault, needle in (('llvm', 'bitcode'), ('lto', 'LTO bytecode'), ('i386', 'not 64-bit x86-64'),
                              ('linked', 'a linked program'), ('junk', '')):
            with self.subTest(fault):
                self.lab.set(fault)
                self.undecided(needle)

    def test_outputs_it_does_not_read(self):
        self.undecided('not an object file', args=['-O2', '-S', 't.c', '-o', 't.s'])
        self.undecided('not an object file', args=['-O2', 't.c', '-o', 't'])
        self.undecided('standard input', args=['-O2', '-c', '-x', 'c', '-', '-o', 't.o'])

    def test_an_objdump_that_fails_decides_nothing(self):
        bad = self.lab.script('bad-objdump', 'raise SystemExit(1)\n')
        self.undecided('failed on the object', extra={'VG_PIN_OBJDUMP': bad})

    def test_an_objdump_that_prints_nothing_decides_nothing(self):
        silent = self.lab.script('silent-objdump', '')
        self.undecided('printed no code', extra={'VG_PIN_OBJDUMP': silent})

    def test_a_plugin_that_is_not_the_pinned_kind_decides_nothing(self):
        paths = self.lab.set()
        shutil.copyfile(paths[0], paths[1])  # the repair plugin pinned as the knockout one
        self.lab.pins([self.lab.pin('clang', 18, paths[0], knockoutPlugin=paths[1],
                                    knockoutSha256=sha256_file(paths[1]))])
        self.undecided('not wipe-knockout-v1 of WipeKnockout')


class TheBuildsOwnObject(Base):
    def build(self, text):
        """An object and a record, as vgpin-cc hands them over."""
        self.source(text)
        with open(os.path.join(self.lab.plugins, 'libWipePin.so'), encoding='utf-8') as f:
            data, rec = assemble(text, json.load(f), 'clang', None)
        for name, content in (('t.o', data), ('t.json', json.dumps(rec).encode())):
            with open(os.path.join(self.lab.work, name), 'wb') as f:
                f.write(content)
        return ['--object', 't.o', '--record', 't.json']

    def test_the_object_given_is_the_one_judged(self):
        options = self.build('f: call:use wipe:32\n')
        self.assertEqual(self.confirm('f: call:use wipe:32\n', 0, options)[0], ['confirmed'])
        # The same record beside an object without the wipe: what is in the source
        # now does not matter.
        stale = self.build('f: call:use wipe:32/0\n')
        self.assertEqual(self.confirm('f: call:use wipe:32\n', 3, stale)[0], ['undecided'])

    def test_a_knockout_record_is_no_repair_record(self):
        options = self.build('f: call:use wipe:32\n')
        path = os.path.join(self.lab.work, 't.json')
        with open(path, encoding='utf-8') as f:
            rec = json.load(f)
        rec.update(schemaVersion='wipe-knockout-v1', component='WipeKnockout')
        with open(path, 'w', encoding='utf-8') as f:
            json.dump(rec, f)
        self.assertIn('not one of the repair plugin', self.confirm('f: call:use wipe:32\n', 3, options)[2])


class NothingOfTheBuildIsTouched(Base):
    def test_no_file_is_written_and_no_option_that_writes_one_is_passed_on(self):
        self.source('f: wipe:32\n')
        before = sorted(os.listdir(self.lab.work))
        self.confirm('f: wipe:32\n', 0, args=['-O2', '-MMD', '-MF', 'dep.d', '-MT', 't.o', '-c', 't.c', '-o', 't.o'])
        self.assertEqual(sorted(os.listdir(self.lab.work)), before)
        for call in self.lab.compiles():
            self.assertFalse([a for a in call['args'] if a.startswith('-M')], call['args'])
            self.assertIn('-O2', call['args'])
            self.assertNotIn('t.o', call['args'])

    def test_what_is_left_of_a_line(self):
        for given, left in (
                (['-O2', '-c', 't.c', '-o', 't.o'], ['-O2', '-c', 't.c']),
                (['-ot.o', '--output=t.o', '-c', 't.c'], ['-c', 't.c']),
                (['-MD', '-MP', '-MFt.d', '-MQ', 'x', '-MJ', 'c.json', '-c', 't.c'], ['-c', 't.c']),
                (['-Wp,-MMD,t.d', '-Wp,-D_FORTIFY_SOURCE=2,-MD,t.d', '-c', 't.c'],
                 ['-Wp,-D_FORTIFY_SOURCE=2', '-c', 't.c']),
                (['-Wa,-adhln=t.lst', '-Wa,--noexecstack,--MD,t.d', '-c', 't.c'], ['-Wa,--noexecstack', '-c', 't.c']),
                (['-save-temps', '--save-temps=cwd', '-c', 't.c'], ['-save-temps=obj', '-save-temps=obj', '-c', 't.c']),
                (['-ftime-trace', '-fdump-tree-all=x', '-fopt-info-vec=y', '-c', 't.c'],
                 ['-c', 't.c']),
                (['-dumpbase', 't', '-aux-info', 'p', '-fprofile-note=n', '-c', 't.c'], ['-c', 't.c']),
                (['-fsave-optimization-record', '-foptimization-record-file=r', '-fdump-ada-spec', '-c', 't.c'],
                 ['-c', 't.c']),
                # Values that look like options, and options that look like those above.
                (['-D', '-MD', '-I', '-o', '-include', '-MF', '-c', 't.c'],
                 ['-D', '-MD', '-I', '-o', '-include', '-MF', '-c', 't.c']),
                (['-Os', '-MCU', '-fopt-info', '-fobjc-arc', '-Xclang', '-disable-O0-optnone', 't.c'],
                 ['-Os', '-MCU', '-fopt-info', '-fobjc-arc', '-Xclang', '-disable-O0-optnone', 't.c'])):
            with self.subTest(' '.join(given)):
                self.assertEqual(vc.quiet_line(given), left)

    def test_clang_keeps_the_option_that_gives_the_record_its_lines(self):
        # Its value is a format or a file. The file is then beside the temporary object.
        for given in ('-fsave-optimization-record', '-fsave-optimization-record=yaml', '-foptimization-record-file=r'):
            with self.subTest(given):
                self.assertEqual(vc.quiet_line([given, '-c', 't.c'], 'clang'), ['-fsave-optimization-record', '-c', 't.c'])

    def test_an_output_file_named_past_the_driver_decides_nothing(self):
        for a, b in (('-Xclang', '-dependency-file'), ('-Xpreprocessor', '-MF'), ('-Xassembler', '-a=x.lst')):
            with self.subTest(a), self.assertRaises(vc.Undecided):
                vc.quiet_line([a, b, '-c', 't.c'])

    def test_the_plugins_variables_are_its_own(self):
        self.confirm('f: wipe:32\n', 0, extra={'WPIN_KNOCKOUT': 'pinned:0:f', 'WPIN_DRY_RUN': '1',
                                               'DEPENDENCIES_OUTPUT': 'deps'})
        asked = [c['wpin'].get('WPIN_KNOCKOUT') for c in self.lab.compiles()]
        self.assertEqual(asked, [None, 'none', 'where', None, 'where', 'pinned:0:vgpin_control_fixed',
                                 'pinned:0:vgpin_control_sized', 'pinned:0:f'])
        self.assertFalse([c for c in self.lab.compiles() if 'WPIN_DRY_RUN' in c['wpin'] or c['deps']])

    def test_a_report_of_an_earlier_run_is_not_left_there(self):
        report = os.path.join(self.lab.root, 'report.json')
        self.confirm('f: wipe:32\n', 0)
        self.assertTrue(os.path.exists(report))
        r = self.lab.confirm(COMPILE, ['--report', report], {'VG_PIN_OBJDUMP': 'no-such-objdump'})
        self.assertEqual((r.returncode, os.path.exists(report)), (4, False))
        os.mkdir(report)                      # and one that cannot go is no run
        r = self.lab.confirm(COMPILE, ['--report', report])
        self.assertEqual(r.returncode, 4)
        self.assertIn('cannot replace the old report', r.stderr)


class Configuration(Base):
    def refused(self, needle, args=COMPILE, options=(), **kw):
        self.source('f: wipe:32\n')
        r = self.lab.confirm(args, options, **kw)
        self.assertEqual(r.returncode, 4, r.stderr)
        self.assertIn(needle, r.stderr)
        self.assertEqual(self.lab.compiles(), [])

    def test_no_knockout_plugin_in_the_pin(self):
        self.lab.set(drop=('knockoutPlugin', 'knockoutSha256'))
        self.refused('has no knockoutPlugin')

    def test_a_knockout_plugin_with_another_sha256(self):
        self.lab.set(pin={'knockoutSha256': '0' * 64})
        self.refused('has sha256')

    def test_the_rest(self):
        self.refused('VGPIN_PINS is not set', drop=('VGPIN_PINS',))
        self.refused('was not found', extra={'VG_PIN_OBJDUMP': 'no-such-objdump'})
        self.refused('nothing is compiled', args=['x.o', '-o', 'x'])
        self.refused('2 inputs to compile', args=['-c', 't.c', 'u.c'])
        self.refused('--object together with --record', options=['--object', 't.o'])
        self.refused('the record cannot be read', options=['--object', 't.o', '--record', 'none.json'])


class InTheWrapper(Base):
    """VG_PIN_CONFIRM=1."""
    GOOD, GONE = 'f: call:use wipe:32\n', 'f: call:use wipe:32/0\n'

    def wrap(self, text, rc, extra=None, args=COMPILE, on='1'):
        self.source(text)
        r = self.lab.run(args, self.lab.cc, dict({'VG_PIN_CONFIRM': on}, **(extra or {})))
        self.assertEqual(r.returncode, rc, r.stderr)
        return r.stderr

    def test_a_confirmed_object_is_kept(self):
        self.assertEqual(self.wrap(self.GOOD, 0), '')
        self.assertTrue(self.lab.exists('t.o'))

    def test_an_object_without_the_wipe_is_withheld(self):
        err = self.wrap(self.GONE, 3)
        self.assertIn('no-trace-in-object', err)
        self.assertFalse(self.lab.exists('t.o'))
        self.assertTrue(self.lab.exists('t.o.vgpin-rejected'))

    def test_which_only_this_check_sees(self):
        self.wrap(self.GONE, 0, on='0')
        self.assertTrue(self.lab.exists('t.o'))
        self.assertEqual(len(self.lab.compiles()), 1)

    def test_nothing_decided_is_withheld_too(self):
        self.lab.set('no-control')
        self.wrap(self.GOOD, 3)
        self.assertFalse(self.lab.exists('t.o'))

    def test_warn_keeps_the_object_and_says_so(self):
        err = self.wrap(self.GONE, 0, {'VG_PIN_MODE': 'warn'})
        self.assertIn('the repair is not confirmed', err)
        self.assertTrue(self.lab.exists('t.o'))

    def test_the_report_goes_beside_the_record(self):
        records = os.path.join(self.lab.root, 'records')
        self.wrap(self.GOOD, 0, {'VG_PIN_RECORD_DIR': records})
        self.assertEqual(sorted(os.listdir(records)), ['t.o.wipe-confirm.json', 't.o.wipe-pin.json'])

    def test_what_an_earlier_compile_left_there_goes_first(self):
        records = os.path.join(self.lab.root, 'records')
        extra = {'VG_PIN_RECORD_DIR': records}
        self.wrap(self.GOOD, 0, extra)
        self.wrap(self.GOOD, 0, extra, on='0')
        self.assertEqual(os.listdir(records), ['t.o.wipe-pin.json'])
        self.wrap('#error\n', 1, extra)
        self.assertEqual(os.listdir(records), [])
        os.mkdir(os.path.join(records, 't.o.wipe-confirm.json'))
        n = len(self.lab.compiles())
        self.assertIn('cannot be removed', self.wrap(self.GOOD, 4, extra))
        self.assertEqual(len(self.lab.compiles()), n)

    def test_it_is_never_skipped_for_want_of_a_part(self):
        for name, change, extra in (('no knockout pin', dict(drop=('knockoutPlugin', 'knockoutSha256')), {}),
                                    ('wrong knockout', dict(pin={'knockoutSha256': '0' * 64}), {}),
                                    ('no objdump', {}, {'VG_PIN_OBJDUMP': 'no-such-objdump'}),
                                    ('no such value', {}, {'VG_PIN_CONFIRM': 'yes'})):
            with self.subTest(name):
                self.lab.set(**change)
                self.wrap(self.GOOD, 4, extra)
                self.assertEqual(self.lab.compiles(), [])

    def test_a_configure_script_that_links_with_nothing_to_repair_goes_on(self):
        self.wrap('main: call:use\n', 0, args=['t.c', '-o', 't'])

    def test_a_knockout_plugin_pinned_as_the_repair_plugin_is_refused(self):
        paths = self.lab.set()
        self.lab.pins([self.lab.pin('clang', 18, paths[1])])
        err = self.wrap(self.GOOD, 3, on='0')
        self.assertIn("the record is 'wipe-knockout-v1', not one of wipe-pin-v3", err)
        self.assertFalse(self.lab.exists('t.o'))

    def test_the_request_never_reaches_a_repair_compile(self):
        self.wrap(self.GOOD, 0, {'WPIN_KNOCKOUT': 'pinned:0:f'}, on='0')
        self.assertNotIn('WPIN_KNOCKOUT', self.lab.compiles()[0]['wpin'])

    def test_the_two_pin_keys_are_checked(self):
        paths = self.lab.set()
        for change, needle in (({'drop': ('knockoutSha256',)}, 'go together'), ({'drop': ('knockoutPlugin',)}, 'go together'),
                               ({'pin': {'knockoutSha256': 'abc'}}, '64 lowercase hex'),
                               ({'pin': {'knockoutPlugin': ''}}, 'non-empty path'),
                               ({'pin': {'env': {'WPIN_KNOCKOUT': '1'}}}, 'not a plugin switch')):
            with self.subTest(str(change)):
                self.lab.set(**change)
                self.assertIn(needle, self.wrap(self.GOOD, 4, on='0'))
        self.lab.set(pin={'plugin': 'plugins/' + os.path.basename(paths[0]),
                          'knockoutPlugin': 'plugins/' + os.path.basename(paths[1])})
        self.wrap(self.GOOD, 0)  # relative to the pins file, both


class InTheWrapperWithGcc(InTheWrapper):
    family = 'gcc'

    def test_a_knockout_plugin_pinned_as_the_repair_plugin_is_refused(self):
        paths = self.lab.set()
        self.lab.pins([self.lab.pin('gcc', 13, paths[1])])
        self.assertIn("the record is 'wipe-knockout-v1'", self.wrap(self.GOOD, 3, on='0'))


class Instructions(unittest.TestCase):
    """What counts as a zero written, in the words of objdump."""

    class Memory:
        """Read-only section 9: 16 zeros, then 16 bytes that are not."""
        zeros = {9: bytes(16) + b'x' * 16}
        objects = {9: [(0, 16), (16, 16)]}
        is_zero, zeros_after = vc.Object.is_zero, vc.Object.zeros_after

    def code(self, text, relocs=()):
        lines = [(4 * n, line.strip()) for n, line in enumerate(text.strip().splitlines())]
        where = {at: (kind, symbol, addend) for at, kind, symbol, addend in relocs}
        return vc.Code(self.Memory(), ('f', bytes(4 * len(lines)), where, 1, 0), lines)

    def zeros(self, text, relocs=()):
        c = self.code(text, relocs)
        return c.bytes, c.unknown

    def test_stores(self):
        for text, expected in (
                ('movq $0x0,(%rdi)', (8, 0)), ('movb $0x0,0x3(%rdi)', (1, 0)), ('movl $0x1,(%rdi)', (0, 0)),
                ('xor %eax,%eax\nmov %rax,(%rdi)', (8, 0)), ('xor %eax,%eax\nmov %al,(%rdi)', (1, 0)),
                ('mov %rax,(%rdi)', (0, 0)), ('andl $0x0,(%rdi)', (4, 0)), ('andl $0x1,(%rdi)', (0, 0)),
                ('pxor %xmm0,%xmm0\nmovups %xmm0,(%rdi)', (16, 0)), ('movups %xmm0,(%rdi)', (0, 0)),
                ('vpxor %xmm0,%xmm0,%xmm0\nvmovdqu %ymm0,(%rdi)', (32, 0)),
                ('pxor %xmm0,%xmm0\nmovq %xmm0,(%rdi)', (8, 0)), ('xorps %xmm0,%xmm0\nmovhps %xmm0,(%rdi)', (8, 0)),
                ('xor %ebx,%ebx\nmovq %rbx,%xmm1\nmovaps %xmm1,(%rdi)', (16, 0)),
                ('xor %eax,%eax\nmovnti %rax,(%rdi)', (8, 0)), ('vmovdqu8 %zmm0,(%rdi){%k1}', (0, 0)),
                # Under a mask, how much of it is written is not known.
                ('vpxor %xmm0,%xmm0,%xmm0\nvmovdqu8 %zmm0,(%rdi){%k1}', (0, 1)),
                # Only the low byte is known to be 0.
                ('mov $0x0,%al\nmov %rax,(%rdi)', (0, 0)), ('mov $0x0,%al\nmov %al,(%rdi)', (1, 0))):
            with self.subTest(text):
                self.assertEqual(self.zeros(text), expected)

    def test_a_register_that_was_overwritten_is_not_zero(self):
        for change in ('mov %rbx,%rax', 'add $0x1,%rax', 'pop %rax', 'sete %al', 'call 100 <g>', 'mul %rbx',
                       'mov (%rsi),%eax', 'lea 0x1(%rbx),%rax', 'cltq', 'xchg %rax,%rbx', 'or %rbx,%rax'):
            with self.subTest(change):
                self.assertEqual(self.zeros(f'xor %eax,%eax\n{change}\nmov %rax,(%rdi)'), (0, 0))
        self.assertEqual(self.zeros('xor %ebx,%ebx\ncall 100 <g>\nmov %rbx,(%rdi)'), (8, 0))

    def test_a_zero_on_one_way_only_is_not_one(self):
        self.assertEqual(self.zeros('test %edi,%edi\njne c <f+0xc>\nxor %eax,%eax\nmov %rax,(%rdi)\nret'), (0, 0))
        self.assertEqual(self.zeros('xor %eax,%eax\njne c <f+0xc>\nxor %eax,%eax\nmov %rax,(%rdi)\nret'), (8, 0))

    def test_filling_before_a_jump_target_is_no_way_to_it(self):
        # gcc -O2 aligns the target of a jump, and here nothing runs into it.
        text = 'pxor %xmm0,%xmm0\ntest %eax,%eax\njne 14 <f+0x14>\nret\n{}\nmovaps %xmm0,(%rsp)\nret'
        for fill in ('xchg %ax,%ax', 'nopl 0x0(%rax)', 'cs nopw 0x0(%rax,%rax,1)'):
            with self.subTest(fill):
                self.assertEqual(self.zeros(text.format(fill)), (16, 0))
        self.assertEqual(self.zeros(text.format('xchg %ax,%bx')), (0, 0))
        # Where the code before does run into it, it is one.
        self.assertEqual(self.zeros(text.format('nop').replace('ret\nnop', 'movaps %xmm1,%xmm0\nnop')), (0, 0))

    def test_a_register_found_to_be_zero_by_a_jump_is_one_on_that_way(self):
        # gcc -Os: `if (x) {...} memset(k, 0, n)` stores x, which is 0 there.
        for text, expected in (
                ('test %ebp,%ebp\nje c <f+0xc>\nret\nmov %ebp,(%rdi)', (4, 0)),
                ('test %ebp,%ebp\nje c <f+0xc>\nmov %ebp,(%rdi)\nret', (0, 0)),
                ('test %ebp,%ebp\njne c <f+0xc>\nmov %ebp,(%rdi)\nret', (4, 0)),
                ('test %ebp,%ebp\njne c <f+0xc>\nret\nmov %ebp,(%rdi)', (0, 0)),
                ('cmp $0x0,%rbp\njne c <f+0xc>\nmov %rbp,(%rdi)\nret', (8, 0)),
                ('cmp $0x1,%rbp\njne c <f+0xc>\nmov %rbp,(%rdi)\nret', (0, 0)),
                ('test %ebp,%ebx\njne c <f+0xc>\nmov %ebp,(%rdi)\nret', (0, 0)),
                ('test %ebp,%ebp\njne c <f+0xc>\nmov %rbp,(%rdi)\nret', (0, 0)),   # the upper half is not known
                ('test %ebp,%ebp\nmov %rsi,%rbx\njne 10 <f+0x10>\nmov %ebp,(%rdi)\nret', (4, 0)),
                ('test %ebp,%ebp\nmov %rsi,%rbp\njne 10 <f+0x10>\nmov %ebp,(%rdi)\nret', (0, 0)),
                ('test %ebp,%ebp\nadd $0x1,%rbx\njne 10 <f+0x10>\nmov %ebp,(%rdi)\nret', (0, 0)),
                ('test %ebp,%ebp\njs c <f+0xc>\nmov %ebp,(%rdi)\nret', (0, 0))):
            with self.subTest(text):
                self.assertEqual(self.zeros(text), expected)

    def test_a_copy_of_a_register_found_to_be_zero_is_one_as_well(self):
        # gcc-12 -Oz: `r = step(); if (r) ...` keeps r in %r12d and tests %eax.
        text = '{}\ntest %eax,%eax\njne 10 <f+0x10>\nmov %{},(%rdi)\nret'
        for before, stored, expected in (
                ('mov %eax,%r12d', 'r12d', 4), ('mov %eax,%r12d', 'r12', 0), ('mov %rax,%r12', 'r12d', 4),
                ('mov %rax,%r12', 'r12', 0), ('mov %ebx,%r12d', 'r12d', 0), ('mov %ax,%r12w', 'r12d', 0),
                ('mov (%rax),%r12d', 'r12d', 0), ('lea (%rax),%r12d', 'r12d', 0), ('add %eax,%r12d', 'r12d', 0)):
            with self.subTest(before, stored=stored):
                self.assertEqual(self.zeros(text.format(before, stored)), (expected, 0))
        # Either was written again after the copy was made, before the test or after it.
        for between in ('mov %ebx,%eax', 'mov %ebx,%r12d', 'pop %rax', 'call 100 <g>'):
            two = f'mov %eax,%r12d\n{between}\ntest %eax,%eax\njne 14 <f+0x14>\nmov %r12d,(%rdi)\nret'
            self.assertEqual(self.zeros(two), (0, 0), between)
        late = 'mov %eax,%r12d\ntest %eax,%eax\nmov %esi,%{}\njne 14 <f+0x14>\nmov %r12d,(%rdi)\nret'
        self.assertEqual(self.zeros(late.format('eax')), (4, 0))
        self.assertEqual(self.zeros(late.format('r12d')), (0, 0))

    def verdict(self, repaired, without, length):
        """The verdict when the unit is one function, these lines of objdump."""
        texts = [[(4 * n, line.strip()) for n, line in enumerate(t.splitlines())] for t in (repaired, without)]

        class Two(vc.Reader):
            def lines(self, path, obj):
                return {1: texts[path]}

        objects = []
        for n, lines in enumerate(texts):
            obj = self.Memory()
            obj.functions = [('f', bytes([n] * 4 * len(lines)), {}, 1, 0)]
            obj.bodies = lambda obj=obj: vc.Object.bodies(obj)
            objects.append(obj)
        return Two(None).verdict(length, 'zero', 0, objects[0], 1, objects[1])[0]

    def test_a_register_an_if_found_to_be_0_and_is_put_aside_hides_no_wipe(self):
        # gcc -O2, a memset of 16 behind `if (p == 0) p = other();`: without the
        # memset the compiler has another register free and saves p, 0 there.
        aside = 'test %rax,%rax\nje c <f+0xc>\nret\nmov %rax,0x8(%rsp)\nret'
        wipe = 'test %edi,%edi\nje 10 <f+0x10>\npxor %xmm0,%xmm0\nmovaps %xmm0,(%rsi)\nret'
        self.assertEqual(self.verdict(wipe, aside, 16), 'confirmed')
        self.assertEqual(self.verdict(wipe, aside, 32), 'too-few')
        self.assertEqual(self.verdict('call 0 <g>\nret', aside, 16), 'unclear')
        # And with such a register as the only zero there is, it is one.
        self.assertEqual(self.verdict(aside, 'call 0 <g>\nret', 8), 'confirmed')

    def test_loads_of_zeros(self):
        def rodata(at, kind, addend):
            return [(at, kind, ('.rodata', 3, 9, 0, 0), addend)]
        for load, store in (('mov 0x0(%rip),%rax', '%rax'), ('mov 0x0(%rip),%al', '%al'), ('movzbl 0x0(%rip),%eax', '%al'),
                            ('movzwl 0x0(%rip),%eax', '%ax'), ('movdqu 0x0(%rip),%xmm0', '%xmm0')):
            size = {'%rax': 8, '%al': 1, '%ax': 2, '%xmm0': 16}[store]
            for addend, expected in ((-3, size), (16 - size - 3, size), (16 - 3, 0), (16 - size - 2, 0)):
                with self.subTest(load, addend=addend):
                    self.assertEqual(self.zeros(f'{load}\nmov{"ups" * (size == 16)} {store},(%rdi)', rodata(1, 2, addend)),
                                     (expected, 0))
        # An element of a table: which one is not known.
        self.assertEqual(self.zeros('movzbl 0x0(,%rbx,1),%eax\nmov %al,(%rdi)', rodata(0, 11, 0)), (0, 0))
        # Out of the global offset table comes the address, and not what is there.
        got = [(1, 42, ('zeros', 1, 9, 0, 0), -3)]
        self.assertEqual(self.zeros('mov 0x0(%rip),%rax\nmov %rax,(%rdi)', got), (0, 0))
        self.assertEqual(self.zeros('mov 0x0(%rip),%rax\nmov 0x8(%rax),%rbx\nmov %rbx,(%rdi)', got), (8, 0))
        self.assertEqual(self.zeros('mov 0x0(%rip),%rax\nmov 0x9(%rax),%rbx\nmov %rbx,(%rdi)', got), (0, 0))

    def test_rep_stos(self):
        self.assertEqual(self.zeros('xor %eax,%eax\nmov $0x20,%ecx\nrep stos %rax,%es:(%rdi)'), (256, 0))
        self.assertEqual(self.zeros('xor %eax,%eax\nrep stos %al,%es:(%rdi)'), (0, 1))
        self.assertEqual(self.zeros('mov $0x20,%ecx\nrep stos %rax,%es:(%rdi)'), (0, 0))

    def test_string_instructions_as_binutils_prints_them_from_2_46_on(self):
        for to, of in (('%es:(%rdi)', '%ds:(%rsi)'), ('(%rdi)', '(%rsi)')):
            with self.subTest(to):
                self.assertEqual(self.zeros(f'xor %eax,%eax\nmov $0x20,%ecx\nrep stos %rax,{to}'), (256, 0))
                self.assertEqual(self.zeros(f'xor %eax,%eax\nrep stos %al,{to}'), (0, 1))
                self.assertEqual(self.zeros(f'mov $0x20,%ecx\nrep stos %rax,{to}'), (0, 0))
                self.assertEqual(self.zeros(f'xor %eax,%eax\nstos %eax,{to}'), (4, 0))
                # A copy, from a constant of zeros and from anywhere else.
                source = [(1, 2, ('.rodata', 3, 9, 0, 0), -3)]
                copy = f'lea 0x0(%rip),%rsi\nmov $0x2,%ecx\nrep movsq {of},{to}'
                self.assertEqual(self.zeros(copy, source), (16, 0))
                self.assertEqual(self.zeros(copy.replace('lea 0x0(%rip),%rsi', 'mov %rbx,%rsi')), (0, 0))
        # No copies: a store of the low half of a register, and a load that extends a sign.
        self.assertEqual(self.zeros('xorps %xmm0,%xmm0\nmovsd %xmm0,(%rdi)'), (8, 0))
        self.assertEqual(self.zeros('movslq (%rsi),%rax\nmovsbl (%rdi),%eax'), (0, 0))

    def test_a_count_that_was_pushed_and_popped(self):
        text = 'xor %eax,%eax\npush $0x20\n{}pop %rcx\nrep stos %al,%es:(%rdi)'
        for between in ('', 'mov %rbx,%rdi\n', 'xor %edx,%edx\n'):
            self.assertEqual(self.zeros(text.format(between)), (32, 0))
        self.assertEqual(self.zeros(text.format('call 100 <g>\n')), (0, 0))      # %rax is lost as well
        # On top of the stack is something else then.
        for between in ('push %rbx\n', 'pop %rbx\n', 'sub $0x8,%rsp\n', 'mov %rdx,(%rsp)\n'):
            self.assertEqual(self.zeros(text.format(between)), (0, 1), between)
        self.assertEqual(self.zeros('push $0x0\npop %rax\nmov %rax,(%rdi)'), (8, 0))

    def test_a_zero_that_was_exchanged(self):
        text = 'xor %eax,%eax\nxchg %eax,%ebp\nmov %{},(%rdi)'
        self.assertEqual(self.zeros(text.format('ebp')), (4, 0))
        self.assertEqual(self.zeros(text.format('eax')), (0, 0))
        self.assertEqual(self.zeros(text.format('rax').replace('xor', 'mov $0x5,%ebp\nxor')), (0, 0))

    # gcc -O2 for a block of 88 bytes of which it does not know the alignment.
    ALIGNED = '''lea 0x8(%r13),%rdi
        mov %r13,%rcx
        xor %eax,%eax
        movq $0x0,0x0(%r13)
        movq $0x0,0x50(%r13)
        and $0xfffffffffffffff8,%rdi
        sub %rdi,%rcx
        add $0x58,%ecx
        shr $0x3,%ecx
        rep stos %rax,%es:(%rdi)'''

    def test_rep_stos_with_the_length_gcc_computes_from_the_address(self):
        self.assertEqual(self.zeros(self.ALIGNED), (96, 0))  # 8 + 8 + 80 at least
        # The start is another register's, so the count is not known.
        self.assertEqual(self.zeros(self.ALIGNED.replace('mov %r13,%rcx', 'mov %r12,%rcx')), (16, 1))
        # r13 was changed in between, so it is not the start any more.
        self.assertEqual(self.zeros(self.ALIGNED.replace('mov %r13,%rcx', 'add %rbx,%r13\nmov %r13,%rcx')), (16, 1))

    def test_calls(self):
        memset, copy = (('memset', 0, 0, 0, 0), ('memcpy', 0, 0, 0, 0))
        text = 'xor %esi,%esi\nmov $0x40,%edx\ncall 0 <f>'
        self.assertEqual(self.zeros(text, [(9, 4, memset, -4)]), (64, 0))
        self.assertEqual(self.zeros(text.replace('xor %esi,%esi', 'mov $0x1,%esi'), [(9, 4, memset, -4)]), (0, 0))
        self.assertEqual(self.zeros('xor %esi,%esi\njmp 0 <f>', [(5, 4, memset, -4)]), (0, 1))
        calloc = [(9, 4, ('calloc', 0, 0, 0, 0), -4)]
        self.assertEqual(self.zeros('mov $0x1,%esi\nmov $0x40,%edi\ncall 0 <f>', calloc), (64, 0))
        self.assertEqual(self.zeros('mov $0x1,%esi\nmov %rbx,%rdi\ncall 0 <f>', calloc), (0, 1))
        for at, expected in ((0, (16, 0)), (16, (0, 0))):
            relocs = [(1, 2, ('.rodata', 3, 9, 0, 0), at - 3), (9, 4, copy, -4)]
            self.assertEqual(self.zeros('lea 0x0(%rip),%rsi\nmov $0x10,%edx\ncall 0 <f>', relocs), expected)
            load = [(1, 2, ('.rodata', 3, 9, 0, 0), at - 3)]
            self.assertEqual(self.zeros('movdqa 0x0(%rip),%xmm0\nmovaps %xmm0,(%rdi)', load), expected)

    def test_a_loop_is_marked(self):
        c = self.code('xor %eax,%eax\nmov %rax,(%rdi)\nadd $0x8,%rdi\ncmp %rdi,%rsi\njne 4 <f+0x4>\nret')
        self.assertEqual((c.bytes, c.looped), (8, 1))

    def test_the_least_on_any_way_out(self):
        text = 'call 0 <g>\ntest %eax,%eax\nje 14 <f+0x14>\nmovq $0x0,(%rdi)\nmovq $0x0,(%rdi)\nmovb $0x0,(%rdi)\nret'
        c = self.code(text, [(1, 4, ('g', 0, 0, 0, 0), -4)])
        self.assertEqual(c.least(vc.sized, 0), {'': [1], 'g': [1]})
        # A jump this does not follow is a way out in one reading and none in the other.
        c = self.code(text.replace('je 14 <f+0x14>', 'je 0 <f>'), [(1, 4, ('g', 0, 0, 0, 0), -4),
                                                                  (9, 4, ('f.cold', 2, 5, 0, 0), -4)])
        self.assertEqual(c.least(vc.sized, 0)[''], [0])
        self.assertEqual(c.least(vc.sized, vc.NEVER)[''], [17])

    def test_a_way_the_object_without_the_wipe_takes_elsewhere_is_no_way_without_it(self):
        g, cold = ('g', 0, 0, 0, 0), ('f.cold', 2, 5, 0, 0)
        a = self.code('call 0 <g>\nmovq $0x0,(%rdi)\nret', [(1, 4, g, -4)])
        b = self.code('call 0 <g>\njmp 0 <f>\nret', [(1, 4, g, -4), (5, 4, cold, -4)])
        self.assertEqual(vc.Reader.on_every_way({'f': [a]}, {'f': [b]}), {'f': [0, 0]})
        b = self.code('call 0 <g>\nnop\nret', [(1, 4, g, -4)])
        self.assertEqual(vc.Reader.on_every_way({'f': [a]}, {'f': [b]}), {'f': [8, 0]})

    def test_a_call_that_does_not_come_back_is_no_way_out(self):
        c = self.code('test %eax,%eax\nje c <f+0xc>\ncall 0 <f>\nmovq $0x0,(%rdi)\nret',
                      [(9, 4, ('__stack_chk_fail', 0, 0, 0, 0), -4)])
        self.assertEqual(c.least(vc.sized, 0)[''], [8])

    def test_a_zero_kept_across_a_call_of_a_function_that_leaves_the_register_alone(self):
        # gcc -O2 does this between functions of one unit (-fipa-ra).
        caller = ['pxor %xmm0,%xmm0', 'call 10 <g>', 'movaps %xmm0,(%rdi)', 'ret']
        for body, relocs, expected in ((['mov (%rdi),%rax', 'ret'], {}, 16), (['pxor %xmm0,%xmm1', 'ret'], {}, 0),
                                       (['call 0 <x>', 'ret'], {21: (4, ('x', 0, 0, 0, 0), -4)}, 0),
                                       (['vzeroall', 'ret'], {}, 0)):
            with self.subTest(body[0]):
                obj = self.Memory()
                obj.functions = [('f', bytes(16), {}, 1, 0), ('g', bytes(4 * len(body)), {k - 16: r for k, r in relocs.items()}, 1, 16)]
                text = {1: [(4 * n, line) for n, line in enumerate(caller + body)]}
                f = obj.functions[0]
                c = vc.Code(obj, f, vc.part_of(f, text), vc.Kept(obj, text))
                self.assertEqual(c.bytes, expected)


    def test_a_long_chain_of_calls(self):
        # Each function calls the next one, and the last one uses %xmm0.
        n = 3000
        obj, body = self.Memory(), ['call 0 <x>', 'ret']
        obj.functions = [('f', bytes(8), {1: (4, ('.text', vc.STT_SECTION, 1, 0, 0), 8 * k + 5)}, 1, 8 * k) for k in range(n)]
        obj.functions += [('last', bytes(8), {}, 1, 8 * n)]
        text = {1: [(4 * k, line) for k, line in enumerate(body * n + ['pxor %xmm0,%xmm0', 'ret'])]}
        left = vc.Kept(obj, text)((1, 0))
        self.assertNotIn('v0', left)
        self.assertIn('v1', left)


class ObjectFiles(unittest.TestCase):
    """What is read out of the file itself."""

    def object(self, *args, **kw):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, 'x.o')
            with open(path, 'wb') as f:
                f.write(elf(*args, **kw))
            return vc.Object(path)

    F = [('f', b'\xc3', [])]

    def test_only_bytes_that_stay_zero_are_zeros(self):
        self.assertTrue(self.object(self.F, bytes(32)).is_zero(3, 0, 32))
        self.assertFalse(self.object(self.F, bytes(31) + b'x').is_zero(3, 0, 32))
        # The linker writes an address over 8 of them.
        moved = self.object(self.F, bytes(32), extra=[('.rela.rodata', 4, 0, 3, struct.pack('<QQq', 8, 1 << 32 | 1, 0))])
        self.assertEqual([moved.is_zero(3, at, 8) for at in (0, 8, 16)], [True, False, True])
        # And in a section the program may write to, anything can be there later.
        data = self.object(self.F, extra=[('.data', 1, 3, 0, bytes(32)), ('.data.rel.ro', 1, 2, 0, bytes(32))])
        self.assertEqual([data.is_zero(at, 0, 8) for at in (7, 8)], [False, True])

    def test_two_functions_with_the_same_bytes_and_other_calls_are_not_the_same(self):
        def body(name):
            return self.object([('f', b'\xe8\0\0\0\0\xc3', [(1, 4, name, -4)])]).bodies()
        self.assertEqual(body('memset'), body('memset'))
        self.assertNotEqual(body('memset'), body('memcpy'))

    def test_the_same_code_with_a_longer_name_of_a_file_in_it(self):
        # --coverage: the path of the output is in the object, as a symbol of its length.
        def code(size, at=0):
            obj = self.object([('f', b'\xe8\0\0\0\0\xc3', [(1, 4, 'g', -4)])])
            name, body, relocs, section, start = obj.functions[0]
            obj.functions = [(name, body, {1: (2, ('path', vc.STT_OBJECT, 3, at, size), -4)}, section, start)]
            return obj.code()
        self.assertEqual(code(31), code(38))
        self.assertNotEqual(code(31), code(31, 8))

    def test_marks(self):
        two = [('f', bytes(20), []), ('g', bytes(8), [])]
        obj = self.object(two, marks=[('f', 4, 0, '$32'), ('g', 2, 0, '%rdx'), ('g', 7, 1, 'loop:31'), ('g', 0, 1, 'loop:')])
        self.assertEqual(obj.places(), {0: {'f': [(4, 32, False)], 'g': [(2, None, False)]},
                                        1: {'g': [(7, 31, True), (0, None, True)]}})
        self.assertEqual(self.object(two).places(), {})


class TheControlUnit(unittest.TestCase):
    def text(self, source, args):
        with tempfile.TemporaryDirectory() as d:
            path = vc.control_file(source, args, d)
            with open(path, encoding='utf-8') as f:
                return os.path.splitext(path)[1], 'extern "C"' in f.read()

    def test_it_is_in_the_units_language(self):
        self.assertEqual(self.text('a.c', ['-c', 'a.c']), ('.c', False))
        self.assertEqual(self.text('a.cpp', ['-c', 'a.cpp']), ('.cpp', True))
        self.assertEqual(self.text('a.c', ['-x', 'c++', '-c', 'a.c']), ('.c', True))
        self.assertEqual(self.text('a.cpp', ['-xc', '-c', 'a.cpp']), ('.cpp', False))
        self.assertEqual(self.text('a.cpp', ['-x', 'c', '-x', 'none', '-c', 'a.cpp']), ('.cpp', True))

    def test_there_is_none_for_llvm_ir(self):
        with self.assertRaises(vc.Undecided):
            vc.control_file('a.ll', ['-c', 'a.ll'], '.')


@unittest.skipUnless(POSIX and shutil.which('objdump'), 'no objdump here')
class TheFakeObjdump(Base):
    def test_it_prints_what_the_real_one_does(self):
        data, _ = assemble(
            'f: call:use zero:8 wipe:16 sized wipe:16/nop to:A fill:8 A:\n', {}, 'clang', None)
        path = os.path.join(self.lab.root, 'x.o')
        with open(path, 'wb') as f:
            f.write(data)
        read = []                       # without the segments, which binutils 2.46 leaves out
        for tool in (os.path.join(self.lab.bin, 'objdump'), shutil.which('objdump')):
            lines = vc.Reader(tool).lines(path, vc.Object(path))
            read.append([(at, i.op, [a.replace('%es:', '') for a in i.args])
                         for at, i in ((at, vc.Instruction(at, text)) for at, text in next(iter(lines.values())))])
        self.assertEqual(read[0], read[1])


if __name__ == '__main__':
    unittest.main()
