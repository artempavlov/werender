import { JobInspector } from './inspector.js';

const { useState, useEffect, useLayoutEffect, useRef, useCallback } = React;
const POLL_INTERVAL = 3000;
const FRAME_LIMIT = 1048574;
const RANGE_LIMIT = 100000;
const BLEND_SIZE_LIMIT = 500 * 1024 * 1024;
const isDenied = error => error?.status === 401 || error?.status === 403;
const liveJob = job => ['pending', 'running', 'paused'].includes(job.status);
const needsAttention = job => job.status === 'failed' || (job.issue_frames ?? job.failed_frames ?? 0) > 0;
const { format: number } = new Intl.NumberFormat('en');
const { format: time } = new Intl.DateTimeFormat('en', { hour: 'numeric', minute: '2-digit', second: '2-digit' });
const jobPath = id => `/jobs/${encodeURIComponent(id)}`;

function apiError(status, body) {
    let message = {
        401: 'Enter the coordinator API key or sign in to your dashboard proxy.',
        403: 'Access denied. Check that you are using the coordinator API key.',
    }[status];
    if (!message) {
        try {
            const detail = JSON.parse(body)?.detail;
            if (typeof detail === 'string') message = detail;
            if (Array.isArray(detail)) message = detail.map(item => item.msg).join('; ');
        } catch { /* Non-JSON errors fall back to the HTTP status. */ }
    }
    return Object.assign(new Error(message || `Coordinator returned HTTP ${status}.`), { status });
}

async function apiFetch(apiKey, endpoint, options) {
    const headers = new Headers(options.headers);
    if (apiKey) headers.set('X-API-Key', apiKey);
    const response = await fetch(`/api${endpoint}`, {
        ...options, headers, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
    });
    if (!response.ok) throw apiError(response.status, await response.text());
    return response;
}

function json(method, data) {
    return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) };
}

function Icon({ name, className = '' }) {
    return <i className={`bi bi-${name} ${className}`} aria-hidden="true" />;
}

function Button({ icon, tone = '', className = '', children, type = 'button', ...props }) {
    return <button type={type} className={`studio-btn${tone ? ` studio-btn-${tone}` : ''} ${className}`} {...props}>
        {icon && <Icon name={icon} />}{children}
    </button>;
}

function Brand() {
    return <span className="brand"><span className="brand-mark" aria-hidden="true">
        <svg viewBox="0 0 28 28" fill="none"><path d="M5.5 7.5H22.5V20.5H5.5zM9.5 7.5v13M18.5 7.5v13M5.5 12h4m9 0h4m-17 4h4m9 0h4" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"/></svg>
    </span><span>WeRender<small>Render coordinator</small></span></span>;
}

function Status({ status }) {
    const modes = {
        pending: ['clock', 'Pending'], running: ['play-fill', 'Running'], paused: ['pause-fill', 'Paused'],
        completed: ['check-lg', 'Completed'], cancelled: ['x-lg', 'Cancelled'], failed: ['exclamation-circle', 'Failed'],
    };
    const [icon, label] = modes[status] ?? ['question-circle', 'Unknown'];
    return <span className={`job-status job-status-${status}`}><Icon name={icon}/>{label}</span>;
}

function Modal({ title, children, onClose, busy = false }) {
    const ref = useRef(null);
    useLayoutEffect(() => {
        const dialog = ref.current;
        dialog.showModal();
        return () => { dialog.close(); };
    }, []);
    return <dialog ref={ref} className="studio-dialog" aria-labelledby="studio-dialog-title"
        onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
        <header className="studio-dialog-head"><h2 id="studio-dialog-title">{title}</h2>
            <Button icon="x-lg" aria-label="Close dialog" onClick={onClose} disabled={busy}/></header>
        {children}
    </dialog>;
}

function WorkerSetup({ onClose }) {
    return <Modal title="Connect a worker" onClose={onClose}>
        <div className="studio-dialog-body">
            <p>A worker runs Blender and sends rendered frames back to this coordinator.</p>
            <ol className="setup-steps">
                <li>Install WeRender and Blender on the worker machine. Make sure the worker can reach the coordinator over a trusted network.</li>
                <li>On the coordinator, find the <strong>Worker API Key</strong> in the terminal or the <code>worker</code> entry in <code>~/.werender/api_keys.json</code>. Share only the worker key securely; do not copy the entire file or use the coordinator key.</li>
                <li>Set <code>WERENDER_API_KEY</code> in the worker’s environment using the worker key, then run <code>werender worker</code>. The worker will appear in the dashboard when registration succeeds.</li>
            </ol>
        </div>
        <footer className="studio-dialog-foot"><Button tone="primary" onClick={onClose}>Done</Button></footer>
    </Modal>;
}

function duration(seconds) {
    if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return null;
    if (seconds < 60) return '< 1 min';
    const minutes = Math.ceil(seconds / 60);
    const days = Math.floor(minutes / 1440), hours = Math.floor(minutes % 1440 / 60), mins = minutes % 60;
    return days ? `${days}d ${hours}h` : hours ? `${hours}h ${mins}m` : `${mins}m`;
}

function JobRow({ job, position, queueSize, selected, disabled, onSelect, onAction, onDialog }) {
    const [showActions, setShowActions] = useState(false);
    const stateAction = { pending: ['start', 'Start', 'play-fill'], running: ['pause', 'Pause', 'pause-fill'], paused: ['resume', 'Resume', 'play-fill'] }[job.status];
    const eta = duration(job.eta_seconds);
    const progress = Math.max(0, Math.min(100, Number(job.progress) || 0));
    const etaLabel = job.status === 'running' ? eta ?? (job.active_workers === 0 ? 'Waiting for workers' : 'Not enough data') : '—';
    const pauseFirst = job.status === 'running';
    return <article className={`job-row${selected ? ' job-row-selected' : ''}`}>
        <div className="job-row-main">
            <div className="job-identity">
                <span className="job-scene-icon"><Icon name="film"/></span>
                <div className="job-name-cell">
                    <h3><button type="button" className="job-name" onClick={onSelect} disabled={disabled}
                        aria-expanded={selected} aria-controls={selected ? 'job-inspector' : undefined}>{job.name}</button></h3>
                    <span className="subtext">{position == null ? `Frames ${number(job.frame_start)}–${number(job.frame_end)}` : `Queue #${position + 1} · Frames ${number(job.frame_start)}–${number(job.frame_end)}`}</span>
                </div>
            </div>
            <div className="job-state"><Status status={job.status}/>
                {needsAttention(job) && <span className="job-issue"><Icon name="exclamation-triangle"/>{(job.issue_frames ?? job.failed_frames ?? 0) > 0
                    ? `${number(job.issue_frames ?? job.failed_frames)} with issues` : 'Needs attention'}</span>}
            </div>
            <div className="job-progress">
                <div className="job-progress-label"><span>{number(job.completed_frames)} / {number(job.total_frames)}</span><strong>{progress > 0 && progress < 1 ? '< 1%' : `${Math.floor(progress)}%`}</strong></div>
                <div className="studio-progress" role="progressbar" aria-label={`${job.name} frame progress`} aria-valuenow={progress} aria-valuemin={0} aria-valuemax={100}>
                    <div className={job.status === 'failed' ? 'progress-failed' : ''} style={{ width: `${progress}%` }}/>
                </div>
            </div>
            <div className="job-eta"><strong><span className="mobile-label">ETA </span>{etaLabel}</strong><span className="subtext">{job.active_workers == null ? 'Workers unknown' : `${number(job.active_workers)} ${job.active_workers === 1 ? 'worker' : 'workers'}`}</span></div>
        </div>
        <div className="job-row-tools">
            <div className="job-order">
                <label className="job-priority">Priority <select aria-label={`Priority for ${job.name}`} value={job.priority ?? 5} disabled={disabled}
                    onChange={event => onAction('priority', job, Number(event.target.value))}>
                    {Array.from({length: 10}, (_, index) => <option key={index + 1} value={index + 1}>{index + 1}</option>)}
                </select></label>
                <span className="order-buttons" aria-label="Queue order">
                    <Button icon="arrow-up" title="Move higher" aria-label={`Move higher: ${job.name}`} disabled={disabled || position == null || position === 0}
                        onClick={() => onAction('move', job, 'up')}/>
                    <Button icon="arrow-down" title="Move lower" aria-label={`Move lower: ${job.name}`} disabled={disabled || position == null || position === queueSize - 1}
                        onClick={() => onAction('move', job, 'down')}/>
                </span>
            </div>
            <div className="job-action-buttons">
                {stateAction && <Button icon={stateAction[2]} onClick={() => onAction(stateAction[0], job)} disabled={disabled}>{stateAction[1]}</Button>}
                <Button icon="three-dots" disabled={disabled} onClick={() => setShowActions(old => !old)} aria-label={`More actions for ${job.name}`} title="More actions"
                    aria-expanded={showActions} aria-controls={showActions ? `actions-${job.id}` : undefined}/>
                <Button icon={selected ? 'chevron-up' : 'chevron-down'} disabled={disabled} onClick={onSelect}
                    aria-label={`${selected ? 'Hide' : 'Inspect'} ${job.name}`} aria-expanded={selected} aria-controls={selected ? 'job-inspector' : undefined}/>
            </div>
        </div>
        {showActions && <div className="job-extra" id={`actions-${job.id}`} role="group" aria-label={`Actions for ${job.name}`}>
            <Button icon="pencil" disabled={disabled} onClick={() => onDialog('rename', job)}>Rename job</Button>
            <Button icon="film" disabled={disabled || pauseFirst} onClick={() => onDialog('range', job)}>Edit frame range</Button>
            <Button icon="download" disabled={disabled} onClick={() => onAction('download', job)}>Download .blend</Button>
            <Button icon="arrow-repeat" disabled={disabled || pauseFirst} onClick={() => onDialog('reload', job)}>Replace Blender file</Button>
            {liveJob(job) && <Button icon="stop-circle" disabled={disabled} onClick={() => onDialog('cancel', job)}>Cancel render job</Button>}
            <Button icon="trash" tone="danger-quiet" disabled={disabled || pauseFirst} onClick={() => onDialog('delete', job)}>Delete job</Button>
            {pauseFirst && <p className="subtext mb-0">Pause the job to edit its frame range, replace its file, or delete it.</p>}
        </div>}
    </article>;
}

function validFrameRange(first, last) {
    if (first === '' || last === '' || !Number.isInteger(Number(first)) || !Number.isInteger(Number(last))) return 'Enter a whole number for both frames.';
    if (Math.abs(first) > FRAME_LIMIT || Math.abs(last) > FRAME_LIMIT) return 'Enter frame numbers between −1,048,574 and 1,048,574.';
    if (Number(first) > Number(last)) return 'The first frame must be before or equal to the last frame.';
    if (Number(last) - Number(first) + 1 > RANGE_LIMIT) return 'A job can contain no more than 100,000 frames.';
    return '';
}

function JobDialog({ mode, job, onClose, onAction, disabled, busy }) {
    const [name, setName] = useState(job?.name ?? '');
    const [first, setFirst] = useState(String(job?.frame_start ?? 1));
    const [last, setLast] = useState(String(job?.frame_end ?? 100));
    const [file, setFile] = useState(null);
    const [error, setError] = useState('');
    const title = { create: 'New render job', rename: 'Rename job', range: 'Edit frame range', reload: 'Replace Blender file', delete: 'Delete job', cancel: 'Cancel render job', pauseAll: 'Pause all running jobs' }[mode];
    const isRange = mode === 'create' || mode === 'range';
    const isFile = mode === 'create' || mode === 'reload';
    const pauseFirst = job?.status === 'running';
    const locked = disabled || busy || (pauseFirst && ['range', 'reload', 'delete'].includes(mode));
    const rangeError = isRange ? validFrameRange(first, last) : '';

    async function submit(event) {
        event.preventDefault();
        if (locked) return;
        if (rangeError) return setError(rangeError);
        if (mode === 'rename' && !name.trim()) return setError('Enter a name for the job.');
        if (isFile && (!file || file.size === 0 || !file.name.toLowerCase().endsWith('.blend'))) return setError('Choose a non-empty Blender file ending in .blend.');
        if (isFile && file.size > BLEND_SIZE_LIMIT) return setError('Choose a Blender file no larger than 500 MiB.');
        setError('');
        try {
            await onAction(mode, job, { name: name.trim(), first: Number(first), last: Number(last), file });
            onClose();
        } catch (err) { if (!isDenied(err)) setError(err.message); }
    }

    const submitLabel = { create: 'Create job', rename: 'Save name', range: 'Save frame range', reload: 'Replace file', delete: 'Delete job', cancel: 'Cancel render job', pauseAll: 'Pause all' }[mode];
    return <Modal title={title} onClose={onClose} busy={busy}>
        <form onSubmit={submit} noValidate>
            <div className="studio-dialog-body studio-form">
                {job && mode !== 'rename' && <p className="dialog-job-name">{job.name}</p>}
                {(mode === 'create' || mode === 'rename') && <label>Job name {mode === 'create' && <span className="subtext">(optional)</span>}
                    <input autoFocus={mode === 'rename'} type="text" className="studio-input" value={name} maxLength={255} disabled={locked}
                        placeholder={mode === 'create' ? 'Use the file name if left blank' : undefined} onChange={event => setName(event.target.value)} required={mode === 'rename'}/></label>}
                {isFile && <label>{mode === 'create' ? 'Blender file (.blend)' : 'Replacement file (.blend)'}
                    <input type="file" className="studio-input" accept=".blend" onChange={event => setFile(event.target.files[0])} disabled={locked} required/>
                    <small className="subtext">{mode === 'create' ? 'Pack external assets in Blender before uploading if the scene uses them.' : 'Replaces the scene and resets frame progress. Existing files stay on disk.'}</small></label>}
                {isRange && <><div className="form-pair">
                    <label>First frame<input type="number" step="1" min={-FRAME_LIMIT} max={FRAME_LIMIT} value={first} disabled={locked} className="studio-input" onChange={event => setFirst(event.target.value)} required/></label>
                    <label>Last frame<input type="number" step="1" min={-FRAME_LIMIT} max={FRAME_LIMIT} value={last} disabled={locked} className="studio-input" onChange={event => setLast(event.target.value)} required/></label>
                </div><p className="subtext mb-0">{rangeError || `${number(Number(last) - Number(first) + 1)} frames, including the first and last.`}</p></>}
                {mode === 'delete' && <p>Remove this job and its history from the queue? The Blender scene and rendered files on disk will be preserved.</p>}
                {mode === 'cancel' && <p>Stop rendering this job? Completed output files will be kept.</p>}
                {mode === 'pauseAll' && <p>Pause every running job? You can resume individual jobs from the queue.</p>}
                {disabled && <p className="studio-form-error mb-0" role="status">Actions are unavailable until the coordinator reconnects.</p>}
                {pauseFirst && locked && !disabled && !busy && <p className="studio-form-error mb-0" role="status">Pause the job before making this change.</p>}
                {error && <p className="studio-form-error mb-0" role="alert">{error}</p>}
            </div>
            <footer className="studio-dialog-foot"><Button onClick={onClose} disabled={busy}>{['delete', 'cancel', 'pauseAll'].includes(mode) ? 'Go back' : 'Cancel'}</Button>
                <Button type="submit" tone={['delete', 'cancel'].includes(mode) ? 'danger' : 'primary'} disabled={locked}>{busy ? 'Working…' : submitLabel}</Button></footer>
        </form>
    </Modal>;
}

function WorkerList({ workers, available, onSetup }) {
    return <section className="studio-panel fleet-panel" id="workers" aria-labelledby="workers-title">
        <header className="side-heading"><span className="side-icon"><Icon name="pc-display"/></span><h2 id="workers-title">Workers</h2>
            {available && <span className="side-count">{number(workers.length)}</span>}</header>
        {!available ? <div className="side-empty">Connect to view workers.</div> : workers.length === 0 ? <div className="side-empty">
            <div className="offline-worker"><Icon name="pc-display-horizontal"/></div><strong>No workers online</strong>
            <p>Connect a machine to start rendering.</p>
        </div> : <ul className="worker-list">{workers.map(worker => <li key={worker.worker_id}>
            <strong className="worker-name" title={worker.worker_id}>{worker.worker_name || worker.worker_id}</strong>
            <span className={`worker-state${worker.current_task_id != null ? ' worker-rendering' : ''}`}>
                <span className="state-dot"/>{worker.current_task_id != null ? 'Rendering' : 'Idle'}
            </span>
            <span className="subtext worker-spec">{worker.current_frame != null && <>Frame {number(worker.current_frame)} · </>}
                {worker.cpu_cores != null && <>{worker.cpu_cores} cores</>}{worker.gpu_name && <> · {worker.gpu_name}</>}
                {worker.cpu_usage != null && <> · CPU {worker.cpu_usage}%</>}{worker.temperature != null && <> · {worker.temperature} °C</>}</span>
        </li>)}</ul>}
        <div className="side-footer"><Button icon="plus-lg" onClick={onSetup}>Connect a worker</Button></div>
    </section>;
}

function AddonList({ addons, available, error }) {
    return <section className="studio-panel" id="addons" aria-labelledby="addons-title">
        <header className="side-heading"><span className="side-icon"><Icon name="box-seam"/></span><h2 id="addons-title">Add-ons</h2>
            {available && !error && <span className="side-count">{number(addons.length)}</span>}</header>
        {!available || error || addons.length === 0 ? <p className="side-empty side-empty-compact">{error || (!available ? 'Connect to view distributable add-ons.' : 'No distributable add-ons configured.')}</p>
            : <ul className="addon-list">{addons.map(addon => <li key={addon.name}><span><strong>{addon.name}</strong><small className="subtext">{addon.filename}</small></span><small className="subtext">{number(Math.round(addon.size / 1024))} KB</small></li>)}</ul>}
    </section>;
}

function ConnectionForm({ onConnect, hasKey, state }) {
    return <form id="connection" className="connect-form" onSubmit={event => {
        event.preventDefault();
        const field = event.currentTarget.elements.namedItem('api-key');
        const key = field.value.trim();
        field.value = '';
        onConnect(key);
    }}>
        <div><label htmlFor="api-key">Coordinator API key</label>
            <p id="key-help">{hasKey ? 'The current key is kept only until you reload or close this page.' : 'Leave blank if your authenticated proxy supplies the key.'} Use HTTPS or a trusted private network.</p></div>
        <div className="connect-fields">
            <input id="api-key" name="api-key" type="password" autoComplete="off" className="studio-input" aria-describedby="key-help"
                placeholder={hasKey ? 'Enter a different key' : 'Enter API key'}/>
            <Button tone="primary" type="submit" disabled={state === 'loading'}>Connect</Button>
            {hasKey && <Button onClick={() => onConnect('')}>Forget key</Button>}
        </div>
    </form>;
}

const filters = [
    ['all', 'All jobs', () => true], ['active', 'Active', liveJob],
    ['attention', 'Needs attention', needsAttention], ['finished', 'Finished', job => !liveJob(job)],
];
const emptyMessages = {
    active: ['No active jobs', 'Pending, running, and paused jobs appear here.'],
    attention: ['No jobs need attention', 'Jobs with unresolved frame issues or a failed status appear here.'],
    finished: ['No finished jobs', 'Completed, cancelled, and failed jobs appear here.'],
};

function Session({ identity, onConnect }) {
    const [snapshot, setSnapshot] = useState(null);
    const [connection, setConnection] = useState({ state: 'loading', message: '' });
    const [connectionOpen, setConnectionOpen] = useState(false);
    const [workerSetup, setWorkerSetup] = useState(false);
    const [filter, setFilter] = useState('all');
    const [selected, setSelected] = useState(null);
    const [dialog, setDialog] = useState(null);
    const [busy, setBusy] = useState(false);
    const [actionError, setActionError] = useState('');
    const [revision, setRevision] = useState(0);
    const activeAction = useRef(false);
    const wakePoll = useRef(null);
    const state = connection.state;
    const isLive = state === 'live';
    const { controller, apiKey } = identity;

    const request = useCallback(async (endpoint, options = {}, format = 'json') => {
        // Each session owns its requests. A rejected or replaced key cannot publish a late response.
        const session = controller.signal;
        const local = options.signal;
        const combined = local && new AbortController();
        const abort = () => combined.abort();
        if (local) {
            session.addEventListener('abort', abort, { once: true });
            local.addEventListener('abort', abort, { once: true });
            if (local.aborted || session.aborted) abort();
        }
        const signal = combined?.signal ?? session;
        try {
            const response = await apiFetch(apiKey, endpoint, { ...options, signal });
            if (format === 'file') return { blob: await response.blob(), headers: response.headers };
            if (format === 'none' || response.status === 204) return null;
            return await response.json();
        } catch (error) {
            if (isDenied(error) && !signal.aborted) {
                controller.abort();
                setSnapshot(null);
                setSelected(null);
                setDialog(null);
                setActionError('');
                setConnection({ state: 'denied', message: error.message });
            }
            throw error;
        } finally {
            if (local) {
                local.removeEventListener('abort', abort);
                session.removeEventListener('abort', abort);
            }
        }
    }, [identity]);

    useEffect(() => {
        let timer, current;
        let stopped = false;
        async function poll() {
            clearTimeout(timer);
            if (stopped || controller.signal.aborted) return;
            current?.abort();
            const pulse = current = new AbortController();
            const deadline = setTimeout(() => pulse.abort(), 10000);
            const options = { signal: pulse.signal };
            // Add-ons are optional, but an auth denial on any endpoint invalidates the entire session.
            const addons = request('/sync/addons', options).then(value => ({ value }), error => ({ error }));
            try {
                const [jobs, workers] = await Promise.all([request('/jobs', options), request('/workers', options)]);
                if (!Array.isArray(jobs) || !Array.isArray(workers)) throw new Error('Invalid coordinator response');
                if (stopped || controller.signal.aborted || current !== pulse) return;
                setSnapshot(old => ({ jobs, workers, addons: old?.addons ?? [], addonsError: old?.addonsError ?? '', at: new Date() }));
                setConnection({ state: 'live', message: '' });
                const result = await addons;
                if (!stopped && !controller.signal.aborted && current === pulse) {
                    setSnapshot(old => old && ({ ...old, addons: Array.isArray(result.value) ? result.value : old.addons,
                        addonsError: result.error || !Array.isArray(result.value) ? 'Could not refresh add-ons.' : '' }));
                }
            } catch {
                if (stopped || controller.signal.aborted || current !== pulse) return;
                setConnection({ state: 'stale', message: 'Cannot reach the coordinator. Retrying automatically.' });
            } finally {
                clearTimeout(deadline);
                if (!stopped && !controller.signal.aborted && current === pulse) {
                    pulse.abort();
                    timer = setTimeout(poll, POLL_INTERVAL);
                }
            }
        }
        wakePoll.current = poll;
        poll();
        return () => { stopped = true; clearTimeout(timer); current?.abort(); wakePoll.current = null; };
    }, [request, controller]);

    const jobs = snapshot?.jobs ?? [];
    const workers = snapshot?.workers ?? [];
    const live = jobs.filter(liveJob);
    const positions = new Map(live.map((job, index) => [job.id, index]));
    const running = jobs.filter(job => job.status === 'running').length;
    const completedFrames = jobs.reduce((sum, job) => sum + job.completed_frames, 0);
    const totalFrames = jobs.reduce((sum, job) => sum + job.total_frames, 0);
    const sessions = workers.filter(worker => worker.current_task_id != null).length;
    const match = filters.find(([key]) => filter === key);
    const visible = jobs.filter(match[2]);
    const dialogJob = dialog?.id ? jobs.find(job => job.id === dialog.id) : undefined;
    const blocked = !isLive || busy;

    function openDialog(mode, job) {
        if (!blocked) setDialog({ mode, id: job?.id });
    }

    async function perform(action, job, value) {
        if (!isLive || activeAction.current || controller.signal.aborted) throw new Error('Wait for the coordinator to reconnect.');
        if (job?.status === 'running' && ['delete', 'range', 'reload'].includes(action)) throw new Error('Pause the job first.');
        const path = job && jobPath(job.id);
        activeAction.current = true;
        const actionController = new AbortController();
        const transfer = ['create', 'reload', 'download'].includes(action);
        const deadline = setTimeout(() => actionController.abort(), transfer ? 15 * 60_000 : 30_000);
        const send = (url, options, format = 'none') => request(url, { ...options, signal: actionController.signal }, format);
        setBusy(true);
        setActionError('');
        try {
            switch (action) {
                case 'create': case 'reload': {
                    const body = new FormData();
                    if (action === 'create') {
                        body.append('file', value.file); if (value.name) body.append('name', value.name);
                        body.append('frame_start', value.first); body.append('frame_end', value.last);
                    } else body.append('blend', value.file);
                    await send(action === 'create' ? '/jobs/create' : `${path}/reload_blend`, { method: 'POST', body });
                    if (action === 'create') setFilter('all');
                    break;
                }
                case 'range': await send(path, json('PATCH', { start_frame: value.first, end_frame: value.last })); break;
                case 'rename': await send(path, json('PATCH', { name: value.name })); break;
                case 'priority': await send(path, json('PATCH', { priority: value })); break;
                case 'move': await send(`${path}/move`, json('POST', { direction: value })); break;
                case 'delete':
                    await send(path, { method: 'DELETE' });
                    if (selected === job.id) setSelected(null);
                    break;
                case 'download': {
                    const { blob, headers } = await send(`${path}/blend`, {}, 'file');
                    if (controller.signal.aborted) return;
                    const disposition = headers.get('Content-Disposition') || '';
                    const name = disposition.match(/filename\s*=\s*(?:"([^"]+)"|([^;]+))/i);
                    const url = URL.createObjectURL(blob);
                    const link = document.createElement('a');
                    link.href = url; link.download = name?.[1] || name?.[2]?.trim() || `job_${job.id}.blend`;
                    document.body.append(link); link.click(); link.remove();
                    setTimeout(() => URL.revokeObjectURL(url), 1000);
                    return;
                }
                default: await send(action === 'pauseAll' ? '/jobs/pause_all' : `${path}/${action}`, { method: 'POST' });
            }
            if (!controller.signal.aborted) {
                await wakePoll.current?.();
                setRevision(old => old + 1);
            }
        } catch (error) {
            if (!controller.signal.aborted && (actionController.signal.aborted || error instanceof TypeError)) {
                // The change may have committed before the connection failed. Never replay automatically.
                await wakePoll.current?.();
                setRevision(old => old + 1);
                throw new Error(action === 'download' ? 'The download was interrupted. Try again.' :
                    'No confirmation received. Check the queue before repeating this action.');
            }
            throw error;
        } finally {
            clearTimeout(deadline);
            activeAction.current = false;
            if (!controller.signal.aborted) setBusy(false);
        }
    }

    function rowAction(action, job, value) {
        perform(action, job, value).catch(error => {
            if (!controller.signal.aborted) setActionError(`${job.name}: ${error.message}`);
        });
    }

    const connectionLabel = { live: 'Coordinator online', stale: snapshot ? 'Snapshot' : 'Offline', loading: 'Connecting…', denied: 'Not connected' }[state];
    const needsConnection = state === 'denied' || (state === 'stale' && !snapshot);
    const showConnection = connectionOpen || needsConnection;
    return <>
        <a className="studio-skip" href="#queue">Skip to render queue</a>
        <header className="masthead" id="top"><div className="masthead-content"><a href="#top" className="brand-home" aria-label="WeRender home"><Brand/></a>
            <div className="masthead-right"><span className={`connection-pill connection-${state}`} role="status"><span className="state-dot"/>{connectionLabel}</span>
                <Button icon="key" onClick={() => needsConnection ? document.getElementById('api-key')?.focus() : setConnectionOpen(open => !open)}
                    aria-expanded={showConnection} aria-controls={showConnection ? 'connection' : undefined}>Connection</Button></div>
        </div></header>
        <div className="studio-shell">
            <aside className="workspace-rail"><nav aria-label="Workspace">
                <a className="rail-active" href="#queue"><Icon name="layers"/>Render queue</a>
                <a href="#workers"><Icon name="pc-display"/>Workers</a>
                <a href="#addons"><Icon name="box-seam"/>Add-ons</a>
            </nav><button className="rail-help" onClick={() => setWorkerSetup(true)}><Icon name="question-circle"/>Worker setup<Icon name="arrow-up-right"/></button></aside>
            <main className="workspace">
                <header className="workspace-heading"><div><h1>Render queue</h1><p>Manage Blender jobs and inspect rendered frames.</p></div>
                    <div className="heading-actions">{running > 0 && <Button icon="pause-fill" onClick={() => openDialog('pauseAll')} disabled={blocked}>Pause all</Button>}
                        <Button icon="plus-lg" tone="primary" onClick={() => openDialog('create')} disabled={blocked}>New job</Button></div></header>
                {showConnection && <ConnectionForm onConnect={onConnect} hasKey={Boolean(apiKey)} state={state}/>}
                {connection.message && <div className="studio-notice" role="status"><Icon name={state === 'denied' ? 'lock' : 'wifi-off'}/><div>
                    {connection.message} {snapshot && !isLive && <>Showing the last snapshot from <time dateTime={snapshot.at.toISOString()}>{time(snapshot.at)}</time>. Job actions are disabled.</>}
                </div></div>}
                <section className="metrics" aria-label="Farm totals">
                    <div><span className="metric-icon"><Icon name="stack"/></span><span><span className="metric-label">Running jobs</span><strong>{snapshot ? number(running) : '—'}</strong>{snapshot && <small> / {number(jobs.length)} total</small>}</span></div>
                    <div><span className="metric-icon metric-worker"><Icon name="hdd-network"/></span><span><span className="metric-label">Workers online</span><strong>{snapshot ? number(workers.length) : '—'}</strong>{sessions > 0 && <small> · {number(sessions)} rendering</small>}</span></div>
                    <div><span className="metric-icon metric-frames"><Icon name="film"/></span><span><span className="metric-label">Completed frames</span><strong>{snapshot ? number(completedFrames) : '—'}</strong>{snapshot && <small> / {number(totalFrames)} frames</small>}</span></div>
                </section>
                <div className="workspace-grid">
                    <section className="studio-panel queue-panel" id="queue" aria-labelledby="queue-title" tabIndex={-1}>
                        <header className="queue-heading"><div><h2 id="queue-title">Jobs</h2><p>{snapshot ? `${number(jobs.length)} ${jobs.length === 1 ? 'job' : 'jobs'} · Scheduler order` : 'Scheduler order'}</p></div>
                            {snapshot && <span className="updated-time"><Icon name="arrow-clockwise"/>Updated <time dateTime={snapshot.at.toISOString()}>{time(snapshot.at)}</time></span>}</header>
                        <div className="queue-filters" aria-label="Filter jobs" role="group">{filters.map(([key, label, predicate]) => <button type="button" key={key} disabled={!isLive}
                            aria-pressed={filter === key} onClick={() => { setFilter(key); setSelected(null); setActionError(''); }}>
                            {label}{snapshot && <span>{number(jobs.filter(predicate).length)}</span>}</button>)}</div>
                        {actionError && <div className="studio-notice action-error" role="alert"><Icon name="exclamation-circle"/>{actionError}</div>}
                        {visible.length === 0 ? <div className="queue-empty">
                            {state === 'loading' ? <div className="queue-loading" role="status"><span/><span/><span/><p>Connecting to the coordinator…</p></div> : <>
                                <div className="queue-empty-icon"><Icon name={snapshot ? (filter === 'attention' ? 'check2-circle' : 'film') : 'lock'}/></div>
                                <h3>{!snapshot ? 'Connect to see jobs' : emptyMessages[filter]?.[0] || 'No render jobs yet'}</h3>
                                <p>{!snapshot ? 'The render queue is available after the coordinator connection is established.' : emptyMessages[filter]?.[1] || 'Upload a Blender scene and choose a frame range to start your first render.'}</p>
                                {isLive && filter === 'all' && <Button icon="plus-lg" tone="primary" onClick={() => openDialog('create')} disabled={blocked}>Create first job</Button>}
                            </>}
                        </div> : <><div className="queue-columns" aria-hidden="true"><span>Job</span><span>Status</span><span>Frame progress</span><span>ETA / Workers</span></div>
                            {visible.map(job => <React.Fragment key={job.id}>
                                <JobRow job={job} position={positions.get(job.id)} queueSize={live.length} selected={selected === job.id}
                                    disabled={blocked} onSelect={() => setSelected(selected === job.id ? null : job.id)} onAction={rowAction} onDialog={openDialog}/>
                                {selected === job.id && <JobInspector job={job} workers={workers} request={request} isLive={isLive} revision={revision}/>}
                            </React.Fragment>)}
                        </>}
                    </section>
                    <aside className="workspace-side" aria-label="Farm resources">
                        <WorkerList workers={workers} available={Boolean(snapshot)} onSetup={() => setWorkerSetup(true)}/>
                        <AddonList addons={snapshot?.addons ?? []} available={Boolean(snapshot)} error={snapshot?.addonsError}/>
                    </aside>
                </div>
            </main>
        </div>
        {workerSetup && <WorkerSetup onClose={() => setWorkerSetup(false)}/>}
        {dialog && (!dialog.id || dialogJob) && <JobDialog key={`${dialog.mode}:${dialog.id}`} mode={dialog.mode} job={dialogJob}
            onClose={() => setDialog(null)} onAction={perform} disabled={!isLive} busy={busy}/>}
    </>;
}

function App() {
    const [identity, setIdentity] = useState(() => ({ apiKey: '', id: 0, controller: new AbortController() }));
    const connect = apiKey => {
        identity.controller.abort();
        setIdentity({ apiKey, id: identity.id + 1, controller: new AbortController() });
    };
    return <Session key={identity.id} identity={identity} onConnect={connect}/>;
}

ReactDOM.createRoot(document.getElementById('root')).render(<App/>);
