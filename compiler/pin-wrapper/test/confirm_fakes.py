"""Fakes for the vgpin-confirm tests, on top of vgpin_fakes.py: a compiler that
turns a one-line-per-function description into a real x86-64 object file, its
repair plugin and that plugin's knockout build, and an objdump for the few
instructions the compiler emits. No real compiler, plugin or binutils is needed.

A source line is `name: step step ...`, and a step is

    call:NAME     a call
    zero:N        N zero bytes written, by nobody's repair
    wipe:N        the same, as a repair the record lists as pinned with length N
    volatile:N    one that is volatile in the source, which the record lists too
    sized         one of unknown length: `rep stos` with a count nobody knows
    bzero:N       a repair in the list barrierCalls
    copy:N        one in zeroCopy
    loop:N        one in bufferBarriers, whose entries have no length: a loop
                  that clears N bytes at most
    fill:N        a repair (barrierCalls) whose fill is not a constant
    instead:N     N zero bytes that are there only without the repair before it
    to:NAME       a jump to the label NAME when a flag is set; `NAME:` is the label
    gone:NAME     a call that only the marked unit has: the compiler deleted it
    moved:NAME    one that only the marked unit does not have
    inline:N@NAME the first wipe of the function NAME, of N bytes, copied here;
                  in the marked unit a call of NAME

A repair of N bytes can be N/M, where M is what the code has for it: a number of
zero bytes, `?` a `rep stos`, `~` one store in a loop, `nop` something that is no
write. With a `-` before it there is no mark of it, and with a `+` only the marked
unit has it. And it can end in @NAME: a copy
of the first such repair of the function NAME, which was inlined here. A line of a
function that only the marked unit has begins with a `+`.

The plugins are JSON files, as in vgpin_fakes.py. Theirs says how the compile
goes wrong, one word in `fault`:

    lost        every repair is listed and none is in the object
    drift       the knockout build emits one more instruction everywhere
    other       the knockout build finds other repairs
    unmatched   the knockout build takes nothing out of the unit, and says so
    first       it takes out the first repair of the function, whichever it is
                asked for, and says so
    length      it takes out what it is asked for and lists it with another length
    part        what it takes out has another length than the repair it is asked for
    part-control  the same, in the control unit alone
    unmarked    it has no mark for the writes of the unit
    fewer       the marked unit lacks the last function
    order       it has them in another order
    no-control  the control unit's repairs are not in the object
    blind       the marks in the control unit give another length
    llvm, lto, i386, linked, junk   what is written instead of an x86-64 object
"""

import json
import os
import struct
import subprocess
import sys

from vgpin_fakes import HERE, Lab, VERSION_TEXT, record, sha256_file  # noqa: F401

CONFIRM = os.path.normpath(os.path.join(HERE, '..', 'vgpin-confirm'))


def elf(functions, rodata=b'', machine=62, kind=1, marks=(), extra=()):
    """An x86-64 object. functions: [(name, code, [(offset, type, symbol, addend)])]
    in one .text. The symbols `.rodata` and `.text` are the sections. marks:
    [(function, offset, number, text)], as WPIN_KNOCKOUT=where writes them. extra:
    more sections, [(name, type, flags, info, content)]; one of type 4 has
    relocations of section `info`."""
    strings, text, relocs = b'\0', b'', []
    symbols, index = [(0, 0, 0, 0, 0), (0, 3, 3, 0, 0), (0, 3, 1, 0, 0)], {'.rodata': 1, '.text': 2}
    places = {}
    for name, code, _ in functions:
        while len(text) % 16:
            text += b'\x90'
        places[name] = len(text)
        index[name] = len(symbols)
        symbols.append((len(strings), 0x12, 1, len(text), len(code)))
        strings += name.encode() + b'\0'
        text += code
    for name, _, rs in functions:
        for off, type_, symbol, addend in rs:
            if symbol not in index:
                index[symbol] = len(symbols)
                symbols.append((len(strings), 0x10, 0, 0, 0))
                strings += symbol.encode() + b'\0'
            relocs.append((places[name] + off, index[symbol] << 32 | type_, addend))
    where, to = b'', []
    for name, off, number, says in marks:
        to.append((len(where), index['.text'] << 32 | 1, places[name] + off))
        where += bytes(8) + struct.pack('<I', number) + says.encode() + b'\0'
    if marks:
        extra = [*extra, ('.wpin.where', 1, 0, 0, where),
                 ('.rela.wpin.where', 4, 0, 7 + len(extra), b''.join(struct.pack('<QQq', *r) for r in to))]
    parts = [('', 0, 0, 0, b''), ('.text', 1, 6, 0, text),
             ('.rela.text', 4, 0, 1, b''.join(struct.pack('<QQq', *r) for r in relocs)), ('.rodata', 1, 2, 0, rodata),
             ('.symtab', 2, 0, 3, b''.join(struct.pack('<IBBHQQ', n, i, 0, s, v, z) for n, i, s, v, z in symbols)),
             ('.strtab', 3, 0, 0, strings), ('.shstrtab', 3, 0, 0, b''), *extra]
    names = b'\0'.join(name.encode() for name, *_ in parts) + b'\0'
    parts[6] = ('.shstrtab', 3, 0, 0, names)
    heads, body, at, name_at = [], b'', 64, 0
    for name, type_, flags, info, part in parts:
        heads.append(struct.pack('<IIQQQQIIQQ', name_at, type_, flags, 0, at + len(body), len(part),
                                 {2: 5, 4: 4}.get(type_, 0), info, 1, 24 * (type_ in (2, 4))))
        name_at += len(name) + 1
        body += part
    return (b'\x7fELF\x02\x01\x01' + bytes(9) + struct.pack('<HHIQQQIHHHHHH', kind, machine, 1, 0, 0, at + len(body), 0,
                                                              64, 0, 0, 64, len(parts), 6) + body + b''.join(heads))


FAKE_CC = r'''
import json, os, re, sys
sys.path.insert(0, __HERE__)
sys.dont_write_bytecode = True
from confirm_fakes import assemble, record
VERSION, FAMILY = __VERSION__, __FAMILY__
args = sys.argv[1:]
with open(os.environ['FAKECC_LOG'], 'a') as f:
    f.write(json.dumps({'argv0': sys.argv[0], 'args': args,
                        'wpin': {k: v for k, v in os.environ.items() if k.startswith('WPIN_')},
                        'deps': os.environ.get('DEPENDENCIES_OUTPUT')}) + '\n')
if '--version' in args:
    sys.stdout.write(VERSION)
    sys.exit(0)
out = src = plugin = None
i = 0
while i < len(args):
    if args[i] in ('-o', '-MF', '-x', '-D', '-I', '-Xclang'):
        if args[i] == '-o':
            out = args[i + 1]
        if args[i] == '-MF':
            open(args[i + 1], 'w').write('dep\n')
        i += 2
        continue
    if args[i].startswith(('-fpass-plugin=', '-fplugin=')):
        plugin = args[i].split('=', 1)[1]
    elif not args[i].startswith('-'):
        src = args[i]
    i += 1
text = sys.stdin.read() if src is None else open(src).read()
if '#error' in text:
    sys.stderr.write('t.c: error: #error\n')
    sys.exit(1)
spec = json.load(open(plugin)) if plugin else {}
data, rec = assemble(text, spec, FAMILY, os.environ.get('WPIN_KNOCKOUT'))
if plugin:
    with open(os.environ['WPIN_OUT'], 'w') as f:
        json.dump(rec, f)
with open(out, 'wb') as f:
    f.write(data)
'''

FAKE_OBJDUMP = r'''
import sys
sys.path.insert(0, __HERE__)
sys.dont_write_bytecode = True
from confirm_fakes import disassemble
sys.stdout.write(disassemble(open(sys.argv[-1], 'rb').read()))
'''

CONTROL_MODEL = 'vgpin_control_fixed: call:vgpin_control_use wipe:32\nvgpin_control_sized: sized\n'
ZERO, STORE, CALL, NOP, RET = b'\x48\xc7\x44\x24', b'\x48\x89\x44\x24', b'\xe8', b'\x90', b'\xc3'
CLEAR, STOS, JUMP = b'\x31\xc0', b'\xf3\x48\xab', b'\x75'
LISTS = {'wipe': 'pinned', 'volatile': 'pinned', 'sized': 'pinned', 'bzero': 'barrierCalls', 'fill': 'barrierCalls',
         'copy': 'zeroCopy', 'loop': 'bufferBarriers'}


def stores(kind, has):
    """The code of one write; `has` is what is behind the `/` of a step."""
    if has in ('?', '~', 'nop'):
        return {'?': CLEAR + STOS, '~': ZERO + bytes(5) + JUMP + bytes([256 - 11]), 'nop': NOP}[has]
    one = (lambda k: STORE + bytes([k])) if kind == 'fill' else (lambda k: ZERO + bytes([k]) + bytes(4))
    return b''.join(one(k) for k in range(0, int(has), 8))


def assemble(text, spec, family, knockout):
    """(object bytes, record) of a source in the little language above."""
    knocking = spec.get('component', '').startswith('WipeKnockout')
    marking = knocking and knockout == 'where'
    is_control = 'vgpin_control_use' in text
    fault = spec.get('fault', '')
    if is_control:
        text, fault = CONTROL_MODEL, {'no-control': 'lost', 'part-control': 'part'}.get(
            fault, fault if fault in ('drift', 'blind') else '')
    elif fault in ('no-control', 'part-control', 'blind'):
        fault = ''
    target = knockout if knocking and knockout not in ('none', 'where') and fault != 'unmatched' else None
    if target and fault == 'first':
        target = '%s:0:%s' % (target.split(':')[0], target.split(':', 2)[2])
    functions, repairs, marks, removed = [], [], [], []
    for line in text.splitlines():
        if ':' not in line or line.startswith('//'):
            continue
        name, steps = line.split(':', 1)
        code, relocs, labels, jumps, kept = b'', [], {}, [], True
        name, there = name.lstrip('+'), marking or name[0] != '+'
        for step in steps.split():
            kind, _, arg = step.partition(':')
            if step.endswith(':') and not arg:
                labels[kind] = len(code)
                continue
            if kind == 'inline':
                kind, arg = ('call', arg.split('@')[1]) if marking else ('wipe', arg)
            if kind in ('gone', 'moved'):
                kind = 'call' if marking == (kind == 'gone') else ''
            if kind == 'call':
                relocs.append((len(code) + 1, 4, arg, -4))
                code += CALL + bytes(4)
            elif kind == 'to':
                jumps.append((len(code), arg))
                code += JUMP + b'\0'
            elif kind == 'zero' or kind == 'instead' and not kept:
                code += stores(kind, arg)
            if kind not in LISTS:
                continue
            size, _, owner = arg.partition('@')
            size, _, has = size.partition('/')
            has, owner = has or size or '?', owner or name
            seen, has = has[0] != '-', has.lstrip('-') or '0'
            if has[0] == '+':
                has = has[1:] if marking else '0'
            mine = [r for r in repairs if r['list'] == LISTS[kind] and r['function'] == owner]
            if owner == name or not mine:
                mine = [{'list': LISTS[kind], 'function': owner, 'site': f'{LISTS[kind]}:{len(mine)}:{owner}',
                         'length': int(size) if size and kind != 'loop' else None, 'kind': kind}]
                repairs += mine
            repair, kept = mine[0], True
            if target == repair['site']:
                kept = False
                removed += [repair] * (repair not in removed)
            if kept and fault != 'lost':
                code += stores(kind, has)
            if marking and seen:
                says = '%rdx' if kind == 'sized' else ('loop:' if kind == 'loop' else '$') + size
                marks.append((name, len(code), repairs.index(repair), '$31' if fault == 'blind' else says))
                code += NOP
        for at, label in jumps:
            code = code[:at + 1] + bytes([(labels[label] - at - 2) & 255]) + code[at + 2:]
        if there:
            functions.append((name, code + (NOP if knocking and fault == 'drift' else b'') + RET, relocs))
    if marking and fault == 'fewer':
        functions = functions[:-1]
    if marking and fault == 'order':
        functions = functions[::-1]
    if knocking and fault == 'other':
        repairs = repairs[1:]
    rec = record(family, component=spec.get('component'))
    of = {key: [r for r in repairs if r['list'] == key] for key in LISTS.values()}
    rec['pinned'] = [{'function': r['function'], 'index': n, 'lengthBytes': r['length'], 'destKind': 'alloca',
                      'alreadyVolatile': r['kind'] == 'volatile', 'followedByUse': False, 'line': None}
                     for n, r in enumerate(of['pinned'])]
    rec['pinnedCount'] = rec['wouldPinCount'] = len(of['pinned'])
    if removed and fault == 'length':
        rec['pinned'][0]['lengthBytes'] += 1
    for key, done, would in (('barrierCalls', 'barrierCount', 'wouldBarrierCount'),
                             ('zeroCopy', 'repairedCount', 'wouldRepairCount'), ('bufferBarriers', 'count', None)):
        sites = [{'function': r['function'], 'line': None, 'lengthBytes': r['length']} for r in of[key]]
        rec[key] = {'enabled': True, 'sites': sites, done: len(sites)}
        if would:
            rec[key][would] = len(sites)
    rec['barrierCalls']['variableFill'] = {'inSites': len([r for r in repairs if r['kind'] == 'fill']), 'leftAlone': 0}
    if knocking:
        rec['schemaVersion'] = 'wipe-knockout-v1'
        rec['knockout'] = {
            'site': knockout, 'matched': len(removed),
            'removed': [{'site': r['site'], 'function': r['function'], 'line': None,
                         'lengthBytes': 8 if fault == 'part' else r['length']} for r in removed],
            'fill': None if not removed else 'variable' if removed[0]['kind'] == 'fill' else 'zero',
            'marks': [{'site': r['site'], 'writes': 1, 'marked': int(fault != 'unmarked')} for r in repairs] * marking}
    rec.update(spec.get('over', {}))
    if fault == 'llvm':
        return b'BC\xc0\xde' + bytes(60), rec
    if fault == 'junk':
        return b'\x7fELF\x02\x01\x01' + bytes(200), rec
    return elf(functions, machine=3 if fault == 'i386' else 62, kind=2 if fault == 'linked' else 1, marks=marks,
               extra=[('.gnu.lto_.opts', 1, 0, 0, b'x')] if fault == 'lto' else []), rec


def disassemble(data):
    """What `objdump -d -w -z -M att --no-show-raw-insn` prints for elf()."""
    shoff, = struct.unpack_from('<Q', data, 40)
    _, _, _, _, off, size = struct.unpack_from('<IIQQQQ', data, shoff + 64)
    text, at, out = data[off:off + size], 0, ['Disassembly of section .text:', '']
    while at < len(text):
        code = text[at:]
        for start, length, show in (
                (ZERO, 9, lambda c: f'movq   $0x0,{c[4]:#x}(%rsp)'), (STORE, 5, lambda c: f'mov    %rax,{c[4]:#x}(%rsp)'),
                (CALL, 5, lambda c: f'call   {at + 5:x} <f+{at + 5:#x}>'), (NOP, 1, lambda c: 'nop'),
                (RET, 1, lambda c: 'ret'), (CLEAR, 2, lambda c: 'xor    %eax,%eax'),
                (STOS, 3, lambda c: 'rep stos %rax,%es:(%rdi)'),
                (JUMP, 2, lambda c: f'jne    {at + 2 + (c[1] ^ 128) - 128:x} <f+0x1>')):
            if code.startswith(start):
                out.append(f'    {at:x}:\t{show(code)}')
                at += length
                break
        else:
            raise SystemExit(f'the fake objdump does not know the byte {code[0]:#x}')
    return '\n'.join(out) + '\n'


class ConfirmLab(Lab):
    """A Lab whose clang-18 and gcc-13 are the compiler above, with objdump."""

    def __init__(self, family='clang'):
        super().__init__()
        self.family, self.major = family, 18 if family == 'clang' else 13
        self.cc = f'{family}-{self.major}'
        self.script(self.cc, FAKE_CC.replace('__VERSION__', repr(VERSION_TEXT[self.cc]))
                    .replace('__FAMILY__', repr(family)))
        self.script('objdump', FAKE_OBJDUMP)
        self.set()

    def script(self, name, body):
        path = os.path.join(self.bin, name)
        with open(path, 'w', encoding='utf-8') as f:
            f.write('#!' + sys.executable + '\n' + body.replace('__HERE__', repr(HERE)))
        os.chmod(path, 0o755)
        return path

    def set(self, fault='', knockout_fault=None, drop=(), **over):
        """Write both plugins and pin them. A fault named here is in both; the
        faults of the knockout build alone are in `knockout_fault`."""
        suffix = '' if self.family == 'clang' else 'Gcc'
        paths = []
        for name, f in (('WipePin', fault), ('WipeKnockout', fault if knockout_fault is None else knockout_fault)):
            path = os.path.join(self.plugins, f'lib{name}{suffix}.so')
            with open(path, 'w', encoding='utf-8') as out:
                json.dump({'component': name + suffix, 'fault': f, 'over': over.get(name, {})}, out)
            paths.append(path)
        entry = self.pin(self.family, self.major, paths[0], knockoutPlugin=paths[1], knockoutSha256=sha256_file(paths[1]))
        entry.update(over.get('pin', {}))
        self.pins([{k: v for k, v in entry.items() if k not in drop}])
        return paths

    def confirm(self, args, options=(), extra=None, drop=()):
        return subprocess.run([sys.executable, CONFIRM, *options, '--', self.cc, *args], cwd=self.work,
                              env=self.env(None, extra, drop), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, text=True, timeout=120)
