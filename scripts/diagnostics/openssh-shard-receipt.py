import json
import pathlib
import re
import sys

ANSI = re.compile(r'\x1b\[[0-9;]*m')
STAGES = {'initial-command', 'first-forward', 'second-command', 'second-forward', 'third-forward'}
CHECKPOINTS = STAGES | {'runtime-agent', 'spawn-ssh', 'askpass', 'release-before', 'control', 'verbose-lifecycle'}
TRACE_KIND = re.compile(r'^(mux_[a-z_]+|control_persist_[a-z_]+|muxserver_listen|get_agent_identities|ssh_get_authentication_socket|master-expired|control-socket-missing|control-socket-conflict|forward-failed|authenticated|master-created|master-detached|mux-connected|mux-attempt)$')


def safe_event(event):
    checkpoint = event.get('checkpoint')
    if checkpoint not in CHECKPOINTS:
        return None
    safe = {'checkpoint': checkpoint}
    for key in ['agentSocketPresent', 'agentPidPresent', 'controlExists']:
        if isinstance(event.get(key), bool):
            safe[key] = event[key]
    for key in ['timestamp', 'connections', 'exitCode', 'code']:
        if key in event and (event[key] is None or type(event[key]) is int):
            safe[key] = event[key]
    for key, allowed in [('kind', {'confirmation', 'secret'}), ('operation', {'cancel', 'exit'}), ('mode', {'verbose', 'nonverbose'})]:
        if event.get(key) in allowed:
            safe[key] = event[key]
    prompts = event.get('prompts')
    if isinstance(prompts, list) and all(prompt in {'confirmation', 'secret'} for prompt in prompts):
        safe['prompts'] = prompts
    signal = event.get('signalCode')
    if 'signalCode' in event and (signal is None or isinstance(signal, str) and re.fullmatch(r'SIG[A-Z0-9]+', signal)):
        safe['signalCode'] = signal
    trace = event.get('trace')
    if isinstance(trace, str) and re.fullmatch(r'ssh-\d+\.trace', trace):
        safe['trace'] = trace
        safe['events'] = safe_trace_events(event.get('events', []))
    return safe


def safe_trace_events(events):
    result = []
    for event in events:
        kind = event.get('kind')
        if not isinstance(kind, str) or not TRACE_KIND.fullmatch(kind):
            continue
        safe = {'kind': kind}
        if type(event.get('pid')) is int:
            safe['pid'] = event['pid']
        result.append(safe)
    return result


def receipt(text):
    files = {}
    checkpoints = []
    summaries = []
    forwarding = None
    for raw in text.splitlines():
        line = ANSI.sub('', raw)
        match = re.search(r'([✓❯])\s+(src/\S+\.test\.ts)\s+\((\d+) tests?(?: \| (\d+) failed)?\)\s+([\d.]+)(ms|s)', line)
        if match:
            files[match[2]] = {'tests': int(match[3]), 'failed': int(match[4] or 0), 'duration': float(match[5]), 'durationUnit': match[6]}
        match = re.search(r'(Test Files|Tests)\s+([\d failedpassedskippedtodo|()]+)\s*$', line)
        if match:
            summaries.append({'kind': match[1], 'counts': match[2].strip()})
        match = re.search(r'([✓×]) real OpenSSH shares authentication while owning and releasing forwards\s+([\d.]+)(ms|s)', line)
        if match:
            forwarding = {'passed': match[1] == '✓', 'duration': float(match[2]), 'durationUnit': match[3]}
        match = re.search(r'(\{"checkpoint":.*\})\s*$', line)
        if not match:
            continue
        try:
            event = safe_event(json.loads(match[1]))
        except (json.JSONDecodeError, TypeError, AttributeError):
            continue
        if event:
            checkpoints.append(event)
    unique = list({json.dumps(event, sort_keys=True): event for event in checkpoints}.values())
    return {'files': files, 'summaries': summaries, 'forwarding': forwarding, 'checkpointEmissions': len(checkpoints), 'checkpoints': unique}


if __name__ == '__main__':
    source = pathlib.Path(sys.argv[1])
    output = pathlib.Path(sys.argv[2])
    result = receipt(source.read_text())
    if len(sys.argv) > 4:
        checkpoints = pathlib.Path(sys.argv[4])
        result['checkpointFilePresent'] = checkpoints.exists()
        captured = receipt(checkpoints.read_text() if checkpoints.exists() else '')
        result['checkpoints'] = captured['checkpoints']
        result['checkpointEmissions'] = captured['checkpointEmissions']
    if len(sys.argv) > 3:
        expected = set(pathlib.Path(sys.argv[3]).read_text().splitlines())
        observed = set(result['files'])
        result['composition'] = {'expectedFiles': len(expected), 'observedFiles': len(observed), 'missing': sorted(expected - observed), 'unexpected': sorted(observed - expected), 'match': expected == observed}
    output.write_text(json.dumps(result, indent=2) + '\n')
