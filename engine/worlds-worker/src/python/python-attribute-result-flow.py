"""CPython 3.10 direct-call result occurrences; no values or stack reads."""
import ast
import base64
import atexit
import builtins
import dis
import hashlib
import json
import os
import secrets
import sys
import types


def install_attribute_result_flow(root, entry_digest):
    root = os.path.realpath(root)
    edges, unknowns, files, code_cache, pending = [], set(), {}, {}, {}
    original = builtins.getattr
    run_id = secrets.token_hex(16)
    eligible = sys.implementation.name == 'cpython' and sys.version_info[:2] == (3, 10)
    prior_trace, prior_profile = sys.gettrace(), sys.getprofile()
    reason = 'direct-pairs-only' if eligible else 'interpreter-bytecode-unsupported'
    if prior_trace is not None or prior_profile is not None:
        eligible = False; reason = 'existing-execution-hook'
    count = 0
    source_bytes = 0
    code_records = {}
    code_bytes = 0
    line_entries = 0

    def bind(code):
        nonlocal source_bytes, code_bytes, line_entries
        if id(code) in code_cache: return code_cache[id(code)][1]
        if len(code_cache) >= 1024:
            unknowns.add('code-budget'); return None
        filename = code.co_filename
        if filename.startswith('<'): return None
        filename = os.path.realpath(filename)
        if os.path.commonpath([root, filename]) != root: return None
        code_cache[id(code)] = (code, None)
        if filename not in files:
            if len(files) >= 64: unknowns.add('source-budget'); return None
            with open(filename, 'rb') as stream: raw = stream.read(1048577)
            source_bytes += len(raw)
            if len(raw) > 1048576 or source_bytes > 16777216:
                unknowns.add('source-budget'); return None
            tree = ast.parse(raw, filename)
            compiled = compile(raw, code.co_filename, 'exec', dont_inherit=True, optimize=sys.flags.optimize)
            codes = []
            def visit(c):
                codes.append(c)
                for value in c.co_consts:
                    if isinstance(value, types.CodeType): visit(value)
            visit(compiled)
            sites = [n.value for n in ast.walk(tree) if isinstance(n, ast.DictComp) and isinstance(n.value, ast.Call) and isinstance(n.value.func, ast.Name) and n.value.func.id == 'getattr']
            files[filename] = (hashlib.sha256(raw).hexdigest(), codes, sites)
        digest, codes, sites = files[filename]
        if sum(c == code for c in codes) != 1: unknowns.add('source-code-mismatch'); return None
        instructions = list(dis.get_instructions(code)); pairs = {}; line = code.co_firstlineno
        for index, instruction in enumerate(instructions):
            if instruction.starts_line is not None: line = instruction.starts_line
            if instruction.opname != 'CALL_FUNCTION' or instruction.arg not in (2, 3) or index + 2 >= len(instructions): continue
            consumer, successor = instructions[index + 1:index + 3]
            matches = [s for s in sites if s.lineno <= line <= s.end_lineno]
            if consumer.opname != 'MAP_ADD' or consumer.is_jump_target or successor.is_jump_target or len(matches) != 1: continue
            site = matches[0]
            pairs[instruction.offset] = {'source': {'path': os.path.relpath(filename, root).replace(os.sep, '/'), 'fileDigest': 'sha256:' + digest}, 'codeDigest': 'sha256:' + hashlib.sha256(code.co_code).hexdigest(), 'span': [site.lineno, site.col_offset, site.end_lineno, site.end_col_offset], 'callOffset': instruction.offset, 'consumerOffset': consumer.offset, 'successorOffset': successor.offset, 'callOpcode': 'CALL_FUNCTION', 'consumerOpcode': 'MAP_ADD', 'phase': 'consumer-completed'}
        if pairs:
            lines = [list(row) for row in code.co_lines()]
            if len(code_records) >= 64 or len(code.co_code) > 65536 or code_bytes + len(code.co_code) > 262144 or line_entries + len(lines) > 4096:
                unknowns.add('bytecode-budget'); return None
            source = next(iter(pairs.values()))['source']
            code_digest = next(iter(pairs.values()))['codeDigest']
            identity = source['path'] + '\0' + source['fileDigest'] + '\0' + code_digest + '\0' + str(code.co_firstlineno) + '\0' + json.dumps(lines, separators=(',', ':'))
            code_id = 'sha256:' + hashlib.sha256(identity.encode()).hexdigest()
            if code_id not in code_records:
                code_records[code_id] = {'codeId': code_id, 'source': source, 'codeDigest': code_digest, 'firstLine': code.co_firstlineno, 'lines': lines, 'bytes': base64.b64encode(code.co_code).decode()}
                code_bytes += len(code.co_code); line_entries += len(lines)
            for edge in pairs.values(): edge['codeId'] = code_id
        code_cache[id(code)] = (code, pairs)
        return pairs

    def trace(frame, event, arg):
        key = id(frame)
        try:
            if event == 'call':
                pairs = bind(frame.f_code)
                if pairs: frame.f_trace_opcodes = True; frame.f_trace_lines = False; return trace
                return None
            if event == 'opcode' and key in pending:
                edge, stage = pending[key]
                expected = edge['consumerOffset'] if stage == 0 else edge['successorOffset']
                if frame.f_lasti != expected:
                    pending.pop(key, None); unknowns.add('nonadjacent-execution'); return trace
                if stage == 0: pending[key] = (edge, 1)
                else:
                    pending.pop(key, None)
                    if len(edges) < 256: edges.append(edge)
                    else: unknowns.add('event-budget')
            elif event in ('exception', 'return'): pending.pop(key, None)
        except Exception:
            pending.pop(key, None); unknowns.add('observation-unavailable')
        return trace

    def profile(frame, event, arg):
        nonlocal count
        if event != 'c_return' or arg is not original: return
        try:
            pairs = bind(frame.f_code)
            if not pairs or frame.f_lasti not in pairs: return
            if count >= 256: unknowns.add('event-budget'); return
            count += 1
            edge = dict(pairs[frame.f_lasti]); edge['occurrenceId'] = 'occurrence:' + str(count)
            pending[id(frame)] = (edge, 0)
        except Exception: unknowns.add('observation-unavailable')

    if eligible:
        sys.settrace(trace); sys.setprofile(profile)
    def finish():
        if eligible:
            if sys.gettrace() is not trace or sys.getprofile() is not profile: unknowns.add('execution-hook-replaced')
            sys.setprofile(prior_profile); sys.settrace(prior_trace)
        payload = {'kind': 'PythonAttributeResultFlow', 'version': 1, 'entrypointDigest': 'sha256:' + entry_digest, 'runId': run_id, 'interpreter': {'implementation': sys.implementation.name, 'version': list(sys.version_info[:3])}, 'status': 'observed' if eligible else 'unsupported', 'reason': reason, 'authority': 'repository-influenced-selected-execution', 'valueIdentity': 'unproven', 'fieldState': 'unproven', 'transitiveEffects': 'unproven', 'codes': list(code_records.values()), 'edges': edges, 'unknowns': sorted(unknowns)}
        print('\nWORLDS_ATTRIBUTE_FLOW=' + json.dumps(payload, separators=(',', ':')), flush=True)
    atexit.register(finish)
