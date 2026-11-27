const byId = id => document.getElementById(id);
const labels = {'homr-gpu': 'HOMR GPU', 'homr-cpu': 'HOMR CPU', oemer: 'Oemer', audiveris: 'Audiveris'};
const jobStates = {queued: '待機中', running: '認識中', complete: '完了', partial: '要確認ページあり', failed: '認識結果なし', cancelled: '中止', interrupted: '中断'};
const checkStates = {success: '変換済み', failed: '未出力', skipped: '余白候補', cancelled: '中止', pending: '待機中', unknown: '要確認', primary_only: '追加認識省略'};
let selected, job, snapshot, timer, preview, previewRevision = 0, scoreUrl;
let submitting = false;
const hosted = location.hostname.endsWith('.github.io');
let apiOrigin = hosted ? sessionStorage.getItem('scoreforge-origin') || '' : '';

function backendUrl(path) {
    return path.startsWith('/api/') ? apiOrigin + path : path;
}

function configureHostedPage() {
    byId('remote-panel').hidden = false;
    byId('remote-url').value = apiOrigin;
    byId('remote-form').onsubmit = event => {
        event.preventDefault();
        try {
            const url = new URL(byId('remote-url').value.trim());
            if (url.protocol !== 'https:' || !url.hostname.endsWith('.ts.net') ||
                url.username || url.password || url.port || url.pathname !== '/' || url.search || url.hash) {
                throw Error('Tailscale ServeのHTTPS URLを入力してください。');
            }
            sessionStorage.setItem('scoreforge-origin', url.origin);
            location.reload();
        } catch (error) {
            byId('remote-message').textContent = error.message;
        }
    };
    if (!apiOrigin) {
        byId('remote-message').textContent = 'Tailscaleに接続し、認識PCのURLを設定してください。';
        byId('start').disabled = true;
        return false;
    }
    byId('remote-message').textContent = '接続を確認しています。';
    return true;
}
let historyRevision = 0;

async function request(url, options) {
    const response = await fetch(backendUrl(url), options);
    if (!response.ok) {
        const payload = await response.json().catch(() => null);
        throw new Error(typeof payload?.detail === 'string' ? payload.detail : '処理に失敗しました（' + response.status + '）');
    }
    return response;
}

async function json(url, options) {
    return (await request(url, options)).json();
}

function checkedEngines() {
    return [...byId('engines').querySelectorAll('input:checked')].map(input => input.value);
}

async function loadEngines() {
    const engines = await json('/api/engines');
    const order = ['audiveris', 'homr-gpu', 'homr-cpu', 'oemer'];
    const preferred = order.find(key => engines[key]);
    const comparison = preferred === 'audiveris' ? order.slice(1, 3).find(key => engines[key]) : null;
    for (const key of order) {
        const available = engines[key];
        const label = document.createElement('label');
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.value = key;
        input.disabled = !available;
        input.checked = key === preferred || key === comparison;
        label.append(input, labels[key] + (available ? '' : '（未検出）'));
        byId('engines').append(label);
    }
}

function choose(file) {
    if (!file) return;
    selected = file;
    byId('name').textContent = file.name;
}

byId('file').onchange = event => choose(event.target.files[0]);
byId('drop').ondragover = event => event.preventDefault();
byId('drop').ondrop = event => {
    event.preventDefault();
    choose(event.dataTransfer.files[0]);
};

function busy() {
    return submitting || ['queued', 'running'].includes(snapshot?.state);
}

function updateControls() {
    byId('start').disabled = busy();
    byId('cancel').disabled = !job || !busy() || submitting || snapshot?.cancel;
    byId('retry').disabled = !job || busy();
    byId('retry-pending').disabled = !job || busy() || !pendingPages().length;
    byId('history').disabled = submitting;
}

function fileUrl(id, path) {
    return '/api/jobs/' + id + '/files/' + path.split('/').map(encodeURIComponent).join('/');
}

function element(tag, text, className) {
    const node = document.createElement(tag);
    node.textContent = text;
    if (className) node.className = className;
    return node;
}

function action(text, handler) {
    const button = element('button', text);
    button.type = 'button';
    button.onclick = handler;
    return button;
}

function download(entry, title = 'MusicXML') {
    const link = element('a', title);
    link.href = backendUrl(fileUrl(job, entry.file));
    return link;
}

function pageRows() {
    if (!snapshot) return [];
    const selectedPages = new Set(snapshot.selected_pages);
    return snapshot.pages.map((image, index) => {
        const page = index + 1;
        const checks = snapshot.engines.map(engine => {
            const matches = entry => entry.engine === engine && entry.page === page;
            const output = snapshot.results.find(matches);
            const check = snapshot.checks?.find(matches);
            const status = output ? 'success' : check?.status ?? (busy() ? 'pending' : 'unknown');
            return {engine, status, check, output};
        });
        return {image, page, checks};
    }).filter(row => !selectedPages.size || selectedPages.has(row.page));
}

function pendingPages() {
    return pageRows().filter(row => row.checks.every(check => !check.output)).map(row => row.page);
}

function showResults() {
    const body = byId('results');
    const merged = byId('merged');
    body.replaceChildren();
    const portable = Boolean(snapshot && !busy() && Object.keys(snapshot.decision_facts ?? {}).length);
    byId('mobile-report').hidden = !portable;
    if (portable) byId('mobile-review').href = backendUrl('/api/jobs/' + job + '/mobile-review');
    merged.replaceChildren();
    const rows = pageRows();
    const reviewed = rows.filter(row => row.checks.some(check => check.output)).length;
    byId('summary').textContent = rows.length ? reviewed + ' / ' + rows.length + 'ページにMusicXMLあり' :
        (snapshot ? '対象ページの画像はまだありません。' : 'ファイルを選んで認識を開始してください。');
    if (snapshot?.smart_review && snapshot.checks?.some(check => check.engine.startsWith('homr-'))) {
        const homr = snapshot.checks.filter(check => check.engine.startsWith('homr-'));
        const skipped = homr.filter(check => check.status === 'primary_only').length;
        const attempted = homr.filter(check => !['primary_only', 'skipped', 'cancelled'].includes(check.status)).length;
        byId('summary').textContent += '　HOMR追加認識 ' + attempted + 'ページ・省略 ' + skipped + 'ページ' +
            (snapshot.smart_model ? '（' + snapshot.smart_model + '＋ルール）' : '（軽量ルール判定）');
    }
    for (const row of rows) {
        const needsReview = row.checks.some(check => !['success', 'primary_only'].includes(check.status));
        if (byId('filter').value === 'review' && !needsReview) continue;
        const tr = document.createElement('tr');
        const header = element('th', row.page + 'ページ', 'page-cell');
        header.scope = 'row';
        const ink = snapshot.ink?.[row.page];
        if (typeof ink === 'number' && row.checks.some(check => check.status === 'skipped')) {
            header.append(document.createElement('br'), element('small', '暗い画素 ' + (ink * 100).toFixed(3) + '%'));
        }
        const states = document.createElement('td');
        const controls = document.createElement('td');
        for (const {engine, status, check, output} of row.checks) {
            const result = element('div', '', 'engine-result');
            result.append(element('strong', labels[engine] ?? engine));
            result.append(element('span', checkStates[status] + (check?.contrast ? '（補正画像）' : ''), 'status-' + status));
            if (output) {
                result.append(download(output, output.corrections ? '照合版MusicXML' : 'MusicXML'),
                    action('楽譜を表示', () => showPage(row, output)));
                if (output.original) {
                    result.append(download({...output, file: output.original}, '補正前のMusicXML'));
                }
                if (output.corrections?.length) {
                    const detail = document.createElement('details');
                    const list = document.createElement('ul');
                    const changed = output.corrections.filter(item => item.pitch_changed).length;
                    detail.append(element('summary', '補正履歴　音高 ' + changed + '音・記号のみ ' +
                        (output.corrections.length - changed) + '件'));
                    for (const item of output.corrections) {
                        const place = item.part + '・小節 ' + item.measure + '（Audiveris ' + item.reference_measure +
                            '）・音符/休符順 ' + item.event + '・' + item.note;
                        list.append(element('li', place + (item.pitch_changed ?
                            '　' + item.before + ' → ' + item.after + ' 半音' : '　記号を明示')));
                    }
                    detail.append(list);
                    states.append(detail);
                }
            }
            if (check?.tuned_image) {
                const {deskew_degrees: angle, shadow_balance: shadows} = check.tuning;
                const reasons = [angle ? '傾き ' + angle + '°' : '', shadows ? '影を補正' : ''].filter(Boolean);
                const source = element('a', '認識に使った画像（' + reasons.join('・') + '）');
                source.href = backendUrl(fileUrl(job, check.tuned_image));
                source.target = '_blank';
                source.rel = 'noopener';
                result.append(source);
            }
            if (check?.route_reason) result.append(element('small', check.route_reason));
            if (check?.detail) result.append(element('small', check.detail));
            states.append(result);
        }
        controls.append(action('原本を見る', () => showPage(row)));
        if (!busy() && (needsReview || row.checks.some(check => check.status === 'primary_only'))) {
            controls.append(' ', action('このページを再認識', () => retry(String(row.page))));
        }
        tr.append(header, states, controls);
        body.append(tr);
    }
    for (const entry of snapshot?.results.filter(entry => entry.page === 0) ?? []) {
        merged.append(download(entry, (labels[entry.engine] ?? entry.engine) + ' 結合版'),
            action('結合版を表示', () => showPage(null, entry)), ' ');
    }
    updateControls();
}

function clearPreview() {
    previewRevision++;
    preview = null;
    if (scoreUrl) URL.revokeObjectURL(scoreUrl);
    scoreUrl = null;
    for (const id of ['original', 'score']) {
        byId(id).hidden = true;
        byId(id).removeAttribute('src');
    }
    for (const id of ['xml', 'diff', 'pitch-audit', 'sheet']) byId(id).textContent = '';
    byId('prev').disabled = byId('next').disabled = true;
    const review = byId('qwen-review');
    if (review) review.replaceChildren();
    const button = byId('qwen-run');
    if (button) button.disabled = true;
    byId('engraving-tools').hidden = true;
}

const accidentalNames = {sharp: '♯', flat: '♭', natural: '♮', 'double-sharp': '𝄪', 'flat-flat': '𝄫'};

function showPitchAudit(result) {
    const panel = byId('pitch-audit');
    panel.replaceChildren();
    for (const [engine, counts] of Object.entries(result.accidentals ?? {})) {
        const signs = Object.entries(counts).map(([sign, count]) => (accidentalNames[sign] ?? sign) + ' ' + count);
        const coverage = result.coverage?.[engine];
        const totals = coverage ? '　音符 ' + coverage.notes + '、延べ小節 ' + coverage.measures : '';
        panel.append(element('p', labels[engine] + ' の明示記号　' + (signs.join(' ／ ') || '0件') + totals));
    }
    for (const check of result.pitch_checks ?? []) {
        const left = labels[check.base];
        const right = labels[check.engine];
        panel.append(element('p', left + ' ／ ' + right + '　照合できた小節 ' + check.matched_measures +
            '、音高差 ' + check.pitch_count + '、記号のみの差 ' + (check.difference_count - check.pitch_count)));
        if (!check.matched_measures) {
            panel.append(element('p', '音名とリズムが一致する小節を一意に対応付けられませんでした。'));
            continue;
        }
        const list = document.createElement('ul');
        const sign = value => accidentalNames[value] ?? value ?? '明示なし';
        for (const item of check.differences) {
            const place = item.part + '・小節 ' + item.measure + '／' + item.other_measure +
                '、音符・休符順 ' + item.event + '、' + item.step + item.octave;
            const values = left + ' ' + item.alter + '半音（' + sign(item.accidental) + '） ／ ' +
                right + ' ' + item.other_alter + '半音（' + sign(item.other_accidental) + '）';
            list.append(element('li', (item.pitch_differs ? '音高差　' : '記号差　') + place + '　' + values));
        }
        if (list.childElementCount) panel.append(list);
        if (check.difference_count > check.differences.length) {
            panel.append(element('p', '音高差を優先して ' + check.differences.length + ' 件を表示しています。'));
        }
    }
}

function showPage(row, output) {
    clearPreview();
    if (row) {
        byId('original').src = backendUrl(fileUrl(job, 'pages/' + row.image));
        byId('original').hidden = false;
    }
    if (!output) {
        byId('compare').classList.remove('engraving-wide');
        byId('sheet').textContent = '原本 ' + row.page + 'ページ';
        return;
    }
    const selection = {job, output, sheet: 1, max: 1};
    preview = selection;
    byId('engraving-tools').hidden = false;
    updateEngravingLinks(selection);
    byId('qwen-run').disabled = false;
    renderScore(selection);
    if (row) {
        json('/api/jobs/' + job + '/compare/' + row.page).then(result => {
            if (preview !== selection) return;
            showPitchAudit(result);
            byId('diff').textContent = [result.message, ...result.differences.map(diff =>
                (labels[diff.engine] ?? diff.engine) + ' / 小節順 ' + diff.index + ' に差異があります')].join('\n');
        }).catch(error => {
            if (preview === selection) byId('diff').textContent = error.message;
        });
    }
    if (output.file.toLowerCase().endsWith('.mxl')) {
        byId('xml').textContent = '圧縮MusicXML。ダウンロードして楽譜ソフトで開けます。';
    } else {
        request(fileUrl(job, output.file)).then(response => response.text()).then(xml => {
            if (preview === selection) byId('xml').textContent = xml.slice(0, 50000);
        }).catch(error => {
            if (preview === selection) byId('xml').textContent = error.message;
        });
    }
}

async function renderScore(selection) {
    const revision = ++previewRevision;
    const {output, sheet} = selection;
    byId('prev').disabled = byId('next').disabled = true;
    byId('sheet').textContent = '描画中';
    try {
        const params = engravingOptions();
        params.set('sheet', sheet);
        const response = await request('/api/jobs/' + selection.job + '/score/' + output.engine + '/' + output.page + '?' + params);
        const svg = await response.blob();
        if (revision !== previewRevision) return;
        if (scoreUrl) URL.revokeObjectURL(scoreUrl);
        scoreUrl = URL.createObjectURL(svg);
        selection.max = Number(response.headers.get('X-Score-Pages')) || 1;
        byId('score').src = scoreUrl;
        byId('score').hidden = false;
        byId('sheet').textContent = sheet + ' / ' + selection.max;
        byId('prev').disabled = sheet <= 1;
        byId('next').disabled = sheet >= selection.max;
    } catch (error) {
        if (revision !== previewRevision) return;
        byId('score').hidden = true;
        byId('sheet').textContent = '描画失敗。' + error.message;
    }
}

function engravingOptions() {
    return new URLSearchParams({
        layout: byId('engraving-layout').value,
        headings: String(byId('engraving-headings').checked),
    });
}

function updateEngravingLinks(selection) {
    const root = '/api/jobs/' + selection.job + '/engraving/' + selection.output.engine + '/' + selection.output.page;
    byId('engraving-xml').href = backendUrl(root + '/musicxml');
    byId('engraving-print').href = backendUrl(root + '/print?' + engravingOptions());
    byId('engraving-print').hidden = byId('engraving-layout').value === 'recognized';
    byId('engraving-headings').disabled = byId('engraving-layout').value === 'recognized';
    byId('compare').classList.toggle('engraving-wide', byId('engraving-wide').checked || selection.output.page === 0);
}

function changeEngraving() {
    if (!preview) return;
    preview.sheet = 1;
    updateEngravingLinks(preview);
    renderScore(preview);
}

byId('engraving-layout').onchange = changeEngraving;
byId('engraving-headings').onchange = changeEngraving;
byId('engraving-wide').onchange = () => { if (preview) updateEngravingLinks(preview); };

byId('prev').onclick = () => { if (preview?.sheet > 1) { preview.sheet--; renderScore(preview); } };
byId('next').onclick = () => { if (preview && preview.sheet < preview.max) { preview.sheet++; renderScore(preview); } };
byId('filter').onchange = showResults;

function selectJob(id) {
    clearTimeout(timer);
    clearPreview();
    job = id;
    snapshot = null;
    showResults();
    poll(id);
}

async function poll(id) {
    try {
        const current = await json('/api/jobs/' + id);
        if (id !== job) return;
        const changed = !snapshot || snapshot.state !== current.state || snapshot.done !== current.done ||
            snapshot.pages.length !== current.pages.length || snapshot.results.length !== current.results.length;
        snapshot = current;
        byId('state').textContent = [jobStates[current.state], current.done + ' / ' + current.total, current.current].filter(Boolean).join('　');
        byId('progress').max = current.total || 1;
        byId('progress').value = current.done;
        byId('log').textContent = current.log.join('\n');
        if (changed) showResults();
        else updateControls();
        if (['queued', 'running'].includes(current.state)) timer = setTimeout(() => poll(id), 1000);
        else loadHistory();
    } catch (error) {
        if (id !== job) return;
        byId('state').textContent = error.message + '。状態取得を再試行します。';
        timer = setTimeout(() => poll(id), 2500);
    }
}

async function loadHistory() {
    const revision = ++historyRevision;
    try {
        const items = await json('/api/history');
        if (revision !== historyRevision) return;
        const list = byId('history');
        list.replaceChildren(new Option('過去のジョブ', ''));
        for (const item of items) list.append(new Option(item.filename + ' / ' + jobStates[item.state], item.id));
        list.value = job ?? '';
    } catch (error) {
        byId('state').textContent = error.message;
    }
}

function addOptions(form, skipLowInk) {
    form.append('skip_low_ink', String(skipLowInk));
    form.append('contrast_retry', String(byId('contrast').checked));
    form.append('scan_tuning', String(byId('scan-tuning').checked));
}

async function submit(url, form, message) {
    if (submitting) return;
    submitting = true;
    updateControls();
    byId('state').textContent = message;
    try {
        const result = await json(url, {method: 'POST', body: form});
        selectJob(result.id);
    } catch (error) {
        byId('state').textContent = error.message;
    } finally {
        submitting = false;
        updateControls();
    }
}

byId('start').onclick = () => {
    if (!selected) return alert('ファイルを選択してください。');
    const engines = checkedEngines();
    if (!engines.length) return alert('認識エンジンを選択してください。');
    const form = new FormData();
    form.append('file', selected);
    form.append('engines', engines.join(','));
    form.append('dpi', byId('dpi').value);
    form.append('page_range', byId('range').value);
    addOptions(form, byId('skip-ink').checked);
    const smart = engines.length === 2 && engines.includes('audiveris') &&
        engines.some(engine => engine.startsWith('homr-'));
    const mode = byId('recognition-mode').value;
    form.append('smart_review', String(smart && mode !== 'full'));
    form.append('decision_engine', mode === 'lite' ? 'lite' : 'qwen');
    submit('/api/jobs', form, 'ファイルを取り込み中');
};

function retry(pages) {
    if (!job || busy()) return;
    const form = new FormData();
    form.append('pages', pages);
    form.append('engines', checkedEngines().join(','));
    addOptions(form, false);
    submit('/api/jobs/' + job + '/retry', form, '再認識を準備中');
}

byId('retry').onclick = () => retry(byId('range').value);
byId('retry-pending').onclick = () => retry(pendingPages().join(','));
byId('history').onchange = () => {
    if (byId('history').value) selectJob(byId('history').value);
};
byId('cancel').onclick = async () => {
    try {
        await json('/api/jobs/' + job + '/cancel', {method: 'POST'});
    } catch (error) {
        byId('state').textContent = error.message;
    }
};

async function refreshQwen() {
    try {
        const status = await json('/api/qwen');
        const choice = byId('qwen-choice');
        const previous = choice.value;
        const models = status.installed.length ? status.installed : [status.model];
        choice.replaceChildren(...models.map(model => new Option(model, model)));
        if (models.includes(previous)) choice.value = previous;
        choice.disabled = models.length < 2;
        byId('qwen-model').textContent = status.ready ? 'ローカルのOllamaに接続済み' :
            '準備待ち。Ollamaの起動とモデルのダウンロードを確認してください。';
    } catch (error) {
        byId('qwen-model').textContent = error.message;
    }
}

byId('qwen-refresh').onclick = refreshQwen;
byId('qwen-run').onclick = async () => {
    const selection = preview;
    if (!selection) return;
    const button = byId('qwen-run');
    const panel = byId('qwen-review');
    button.disabled = true;
    panel.textContent = '小節の拍数を点検中…';
    try {
        const {job, output} = selection;
        const url = '/api/jobs/' + job + '/review/' + output.engine + '/' + output.page +
            '?model=' + encodeURIComponent(byId('qwen-choice').value || 'qwen3:4b');
        const report = await json(url, {method: 'POST'});
        if (selection !== preview) return;
        panel.replaceChildren(element('p', report.model + ' ／ 点検した小節 ' + report.checked + ' ／ 拍数の確認候補 ' + report.total));
        if (!report.checked) panel.append(element('p', 'この結果に点検対象の小節がありません。'));
        if (report.total > report.findings.length) {
            panel.append(element('p', '拍数の差が大きい ' + report.findings.length + ' 件を表示しています。'));
        }
        if (report.model_error) panel.append(element('p', report.model_error));
        const list = document.createElement('ol');
        for (const item of report.findings) {
            const entry = element('li', item.part + '・小節 ' + item.measure +
                '（パート内の ' + item.measure_index + ' 番目）　期待 ' + item.expected +
                ' ／ 認識 ' + item.actual + '（四分音符換算）');
            if (item.tip) entry.append(element('p', item.tip));
            list.append(entry);
        }
        if (list.childElementCount) panel.append(list);
    } catch (error) {
        if (selection === preview) panel.textContent = error.message;
    } finally {
        if (selection === preview) button.disabled = false;
        refreshQwen();
    }
};

showResults();
if (!hosted || configureHostedPage()) {
    loadEngines().then(() => {
        if (hosted) byId('remote-message').textContent = '認識PCに接続しました。';
        loadHistory();
        refreshQwen();
    }).catch(error => {
        if (hosted) {
            byId('remote-message').textContent = '接続できません。Tailscaleと認識PCの起動、許可アカウントを確認してください。';
            byId('start').disabled = true;
        } else {
            byId('state').textContent = error.message;
        }
    });
}
