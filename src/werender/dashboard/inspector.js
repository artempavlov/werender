const { useEffect, useMemo, useRef, useState } = React;
const FRAMES_PER_PAGE = 48;
const EVENTS_PER_PAGE = 8;
const IMAGE_CACHE_LIMIT = 16 * 1024 * 1024;
const number = new Intl.NumberFormat('en');
const dates = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'medium' });

const states = {
    completed: ['Completed', 'check-lg'], rendering: ['Rendering', 'play-fill'],
    assigned: ['Assigned', 'person-check'], pending: ['Pending', 'dash-lg'],
    retry: ['Retrying', 'arrow-repeat'], failed: ['Failed', 'exclamation-lg'], unknown: ['Unavailable', 'question-lg'],
};

const frameState = task => task?.status === 'pending' && task.failures > 0 ? 'retry' :
    Object.prototype.hasOwnProperty.call(states, task?.status) ? task.status : 'unknown';
const frameIssue = task => task.status === 'failed' || (task.status !== 'completed' && (task.failures > 0 || Boolean(task.error_message)));
const stamp = value => value && !Number.isNaN(Date.parse(value)) ? dates.format(new Date(value)) : 'Unknown time';

function Glyph({ name }) { return <i className={`bi bi-${name}`} aria-hidden="true"/>; }

function TimeStamp({ value }) { return <time dateTime={value}>{stamp(value)}</time>; }

function Chevron({ previous, label, disabled, onClick }) {
    return <button type="button" className="studio-btn inspector-chevron" title={label} aria-label={label} disabled={disabled} onClick={onClick}>
        <Glyph name={previous ? 'chevron-left' : 'chevron-right'}/>
    </button>;
}

function useJobDetails({ path, request, isLive, revision, status, name, priority, frameStart, frameEnd, totalFrames }) {
    const [details, setDetails] = useState(null);
    const [error, setError] = useState('');
    const [retry, setRetry] = useState(0);
    useEffect(() => {
        if (!isLive) return;
        let timer, current, stopped = false;
        async function read() {
            const query = current = new AbortController();
            const deadline = setTimeout(() => query.abort(), 25_000);
            let failed = false;
            try {
                const value = await request(path, { signal: query.signal });
                if (!Array.isArray(value?.tasks)) throw new Error('Invalid job detail response');
                if (!stopped) {
                    setDetails(value);
                    setError('');
                }
            } catch (err) {
                if (!stopped) {
                    failed = true;
                    setError(err?.status === 404 ? 'This job is no longer available.' : 'Could not refresh job details.');
                }
            } finally {
                clearTimeout(deadline);
                if (!stopped && (failed || status === 'running')) timer = setTimeout(read,
                    failed ? 12_000 : totalFrames > 20_000 ? 20_000 : 7_000);
            }
        }
        read();
        return () => { stopped = true; clearTimeout(timer); current?.abort(); };
    }, [path, request, isLive, revision, retry, status, name, priority, frameStart, frameEnd, totalFrames]);
    return { details, error, retry: () => setRetry(value => value + 1) };
}

function cachePreview(cache, id, value) {
    // Only retain a few frames, and don't let large PNGs accumulate in memory.
    cache.set(id, value);
    let size = [...cache.values()].reduce((total, image) => total + (image.size || 0), 0);
    while (cache.size > 1 && (cache.size > 4 || size > IMAGE_CACHE_LIMIT)) {
        const [key, old] = cache.entries().next().value;
        if (old.url) URL.revokeObjectURL(old.url);
        size -= old.size || 0;
        cache.delete(key);
    }
}

function RenderPreview({ path, current, completed, tasks, latest, onChange, request, isLive }) {
    const cache = useRef(new Map());
    const [picture, setPicture] = useState(null);
    const [retry, setRetry] = useState(0);
    const task = tasks.get(current);
    const version = current == null || task?.status !== 'completed' ? null : `${task.id}:${current}:${task.completed_at ?? ''}`;
    useEffect(() => {
        const images = cache.current;
        return () => {
            images.forEach(image => { if (image.url) URL.revokeObjectURL(image.url); });
            images.clear();
        };
    }, []);

    useEffect(() => {
        if (!version || !isLive) return;
        const images = cache.current;
        const cached = images.get(version);
        if (cached) {
            images.delete(version); images.set(version, cached);
            setPicture(cached);
            return;
        }
        const query = new AbortController();
        let stopped = false;
        const deadline = setTimeout(() => query.abort(), 30_000);
        request(`${path}/frames/${current}/preview`, { signal: query.signal }, 'file').then(({ blob }) => {
            if (stopped) return;
            if (blob.type !== 'image/png' || !blob.size) throw new Error('No PNG data');
            const value = { id: version, url: URL.createObjectURL(blob), size: blob.size };
            cachePreview(images, version, value);
            setPicture(value);
        }).catch(error => {
            if (stopped) return;
            const value = { id: version, error: error?.status === 404 ? 'PNG preview unavailable for this frame.' : 'Could not load the PNG preview.' };
            cachePreview(images, version, value);
            setPicture(value);
        }).finally(() => clearTimeout(deadline));
        return () => { stopped = true; clearTimeout(deadline); query.abort(); };
    }, [path, current, version, request, isLive, retry]);

    const currentPreview = picture?.id === version ? picture : null;
    const index = current == null ? -1 : completed.indexOf(current);
    const isLatest = latest != null && latest === current;
    return <section className="preview-panel" aria-labelledby="preview-title">
        <div className="inspector-section-head"><h4 id="preview-title"><Glyph name="image"/>Frame preview</h4>
            {isLatest && <span className="preview-latest">Latest completed</span>}</div>
        <div className="preview-stage">
            {currentPreview?.url ? <img src={currentPreview.url} alt={`Rendered output for frame ${current}`} decoding="async" onError={() => {
                URL.revokeObjectURL(currentPreview.url);
                const result = { id: version, error: 'The rendered PNG could not be opened.' };
                cachePreview(cache.current, version, result);
                setPicture(result);
            }}/>
                : <div className="preview-placeholder" role="status"><Glyph name="image-alt"/>
                    <span>{current == null ? 'No completed frames yet' : currentPreview?.error || (!isLive ? 'Preview unavailable while offline.' : 'Loading PNG preview…')}</span></div>}
        </div>
        <div className="preview-toolbar">
            <span>{current == null ? 'PNG output' : `Frame ${number.format(current)}`}</span>
            <div className="preview-buttons">
                {currentPreview?.error && <button type="button" className="studio-btn" disabled={!isLive} onClick={() => { cache.current.delete(version); setPicture(null); setRetry(value => value + 1); }}>Retry</button>}
                {latest != null && !isLatest && <button type="button" className="studio-btn" disabled={!isLive} onClick={() => onChange(null)}>Latest</button>}
                <Chevron previous label="Previous completed frame" disabled={!isLive || index <= 0} onClick={() => onChange(completed[index - 1])}/>
                <Chevron label="Next completed frame" disabled={!isLive || index < 0 || index >= completed.length - 1} onClick={() => onChange(completed[index + 1])}/>
            </div>
        </div>
    </section>;
}

function FrameMap({ tasks, issues, taskByNumber, workers, isLive, onPreview }) {
    const [issueOnly, setIssueOnly] = useState(false);
    const [page, setPage] = useState(0);
    const [selected, setSelected] = useState(null);
    const [jump, setJump] = useState('');
    const [jumpError, setJumpError] = useState('');
    const results = issueOnly ? issues : tasks;
    const pageCount = Math.max(1, Math.ceil(results.length / FRAMES_PER_PAGE));
    const current = Math.min(pageCount - 1, page);
    const shown = results.slice(current * FRAMES_PER_PAGE, (current + 1) * FRAMES_PER_PAGE);
    const task = taskByNumber.get(selected);
    const worker = workers.find(item => item.worker_id === task?.assigned_worker);
    const label = task ? states[frameState(task)][0] : null;

    function goTo(event) {
        event.preventDefault();
        if (!isLive) return;
        const index = jump !== '' ? tasks.findIndex(item => item.frame_number === Number(jump)) : -1;
        if (index < 0) return setJumpError('Enter a frame number in this job.');
        setJumpError('');
        setIssueOnly(false);
        setPage(Math.floor(index / FRAMES_PER_PAGE));
        setSelected(tasks[index].frame_number);
    }

    return <section className="frame-panel" aria-labelledby="frame-map-title">
        <div className="inspector-section-head"><h4 id="frame-map-title"><Glyph name="grid-3x3-gap"/>Frame map</h4>
            <button type="button" className="studio-btn issues-toggle" aria-pressed={issueOnly} disabled={!isLive} onClick={() => { setIssueOnly(!issueOnly); setPage(0); setSelected(null); }}>
                Issues only <span>{number.format(issues.length)}</span></button></div>
        <div className="frame-legend">{Object.entries(states).filter(([status]) => status !== 'unknown').map(([status, [caption, icon]]) =>
            <span key={status}><span className={`frame-tone frame-${status}`}><Glyph name={icon}/></span>{caption}</span>)}</div>
        {shown.length ? <div className="frame-grid" aria-label="Frames on this page">{shown.map(item => {
            const state = frameState(item);
            return <button type="button" key={item.frame_number} title={`Frame ${item.frame_number} — ${states[state][0]}`}
                aria-label={`Frame ${item.frame_number}, ${states[state][0]}`} aria-pressed={selected === item.frame_number}
                className={`frame-tone frame-${state}`} disabled={!isLive} onClick={() => {
                    setSelected(item.frame_number); if (item.status === 'completed') onPreview(item.frame_number);
                }}><Glyph name={states[state][1]}/></button>;
        })}</div> : <p className="frame-map-empty">{issueOnly ? 'No unresolved frame issues.' : 'No frames in this job.'}</p>}
        <div className="frame-controls">
            <div className="frame-pagination">
                <Chevron previous label="Previous frame page" disabled={!isLive || current <= 0} onClick={() => setPage(current - 1)}/>
                <span aria-live="polite">{shown.length ? `${number.format(shown[0].frame_number)}–${number.format(shown[shown.length - 1].frame_number)}` : 'No frames'}
                    <small>Page {number.format(current + 1)} of {number.format(pageCount)}</small></span>
                <Chevron label="Next frame page" disabled={!isLive || current >= pageCount - 1} onClick={() => setPage(current + 1)}/>
            </div>
            <form className="frame-jump" onSubmit={goTo}><input type="number" step="1" className="studio-input" value={jump} disabled={!isLive}
                aria-label="Frame number to find" placeholder="Frame #" onChange={event => { setJump(event.target.value); setJumpError(''); }}/>
                <button className="studio-btn" disabled={!isLive || jump === ''} type="submit">Go</button></form>
        </div>
        {jumpError && <p className="studio-form-error" role="alert">{jumpError}</p>}
        <div className="frame-diagnostic" aria-live="polite">
            {task ? <><strong>Frame {number.format(task.frame_number)} <span>· {label}</span></strong>
                <dl><div><dt>Worker</dt><dd>{worker?.worker_name || task.assigned_worker || 'Not assigned'}</dd></div>
                    <div><dt>Failed attempts</dt><dd>{task.failures ?? 0}</dd></div>
                    {task.status === 'completed' && task.completed_at && <div><dt>Completed</dt><dd><TimeStamp value={task.completed_at}/></dd></div>}
                    {Number.isFinite(task.render_time_seconds) && <div><dt>Render time</dt><dd>{task.render_time_seconds.toLocaleString('en', { maximumFractionDigits: 1 })} s</dd></div>}
                </dl>{task.error_message && <p className="frame-error"><Glyph name="exclamation-circle"/>{task.error_message}</p>}</>
                : <span className="subtext">Select a frame to see its worker and diagnostics.</span>}
        </div>
    </section>;
}

function Journal({ events, isLive }) {
    const [page, setPage] = useState(0);
    const pages = Math.max(1, Math.ceil(events.length / EVENTS_PER_PAGE));
    const current = Math.min(page, pages - 1);
    return <section className="journal" aria-labelledby="journal-title">
        <div className="inspector-section-head"><h4 id="journal-title"><Glyph name="journal-text"/>Job journal</h4>
            {pages > 1 && <div className="journal-pages"><Chevron previous label="Newer journal entries" disabled={!isLive || current < 1} onClick={() => setPage(current - 1)}/>
                <span>{current + 1} / {pages}</span><Chevron label="Older journal entries" disabled={!isLive || current >= pages - 1} onClick={() => setPage(current + 1)}/></div>}</div>
        {events.length ? <ul className="journal-list">{events.slice(current * EVENTS_PER_PAGE, (current + 1) * EVENTS_PER_PAGE).map(event =>
            <li key={event.id}><TimeStamp value={event.timestamp}/><span>{event.message}</span></li>)}</ul>
            : <p className="subtext mb-0">No events recorded for this job.</p>}
    </section>;
}

export function JobInspector({ job, workers, request, isLive, revision }) {
    const [pinned, setPinned] = useState(null);
    const path = `/jobs/${encodeURIComponent(job.id)}`;
    const { details, error, retry } = useJobDetails({ path, request, isLive, revision, status: job.status,
        name: job.name, priority: job.priority, frameStart: job.frame_start, frameEnd: job.frame_end, totalFrames: job.total_frames });
    const index = useMemo(() => {
        if (!details) return null;
        const tasks = [...details.tasks].sort((a, b) => a.frame_number - b.frame_number);
        const taskByNumber = new Map(), completed = [], issues = [];
        for (const item of tasks) {
            taskByNumber.set(item.frame_number, item);
            if (item.status === 'completed') completed.push(item.frame_number);
            if (frameIssue(item)) issues.push(item);
        }
        return { tasks, taskByNumber, completed, issues };
    }, [details]);
    const latest = details?.latest_completed_frame ?? null;
    const current = index?.taskByNumber.get(pinned)?.status === 'completed' ? pinned : latest;
    return <section className="job-inspector" id="job-inspector" aria-label={`Details for ${job.name}`}>
        <div className="inspector-heading"><div><h3>Job details</h3><span className="subtext">{job.name}</span></div>
            <button className="studio-btn" type="button" title="Refresh job details" onClick={retry} disabled={!isLive}><Glyph name="arrow-clockwise"/>Refresh</button></div>
        {error && <p className="studio-form-error" role="status">{error} {details && 'Showing the last available details.'}</p>}
        {details?.output_directory && <p className="subtext">Output on coordinator: <code style={{ overflowWrap: 'anywhere' }}>{details.output_directory}</code></p>}
        {index ? <><div className="inspector-grid">
            <RenderPreview path={path} current={current} completed={index.completed} tasks={index.taskByNumber}
                latest={latest} onChange={setPinned} request={request} isLive={isLive}/>
            <FrameMap tasks={index.tasks} issues={index.issues} taskByNumber={index.taskByNumber} workers={workers} isLive={isLive} onPreview={setPinned}/>
        </div><Journal events={details.events ?? []} isLive={isLive}/></> : !error && <p className="subtext mb-0" role="status">{isLive ? 'Loading frame diagnostics…' : 'Frame diagnostics are unavailable while offline.'}</p>}
    </section>;
}
