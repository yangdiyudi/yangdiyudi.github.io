(function () {
    var ESSAYS = window.FLTRP_ESSAYS || [];
    var QUESTIONS = window.FLTRP_QUESTIONS || [];
    var REAL_ESSAYS = window.FLTRP_REAL_ESSAYS || [];
    var REAL_QUESTIONS = window.FLTRP_REAL_QUESTIONS || [];
    var AUDIO_MANIFEST = null;
    var AUDIO_MAP = window.FLTRP_AUDIO_MAP || {};
    var audioState = { current: null };
    var demoAudio = null;
    var inlineAudioKey = null;

    var SHARE_CODE = 'K3OEOMG7OF';
    var ACCESS_KEY = 'fltrp_access_cache_v1';
    var FEEDBACK_KEY = 'fltrp_feedback_records_v1';
    var RATE_KEY = 'fltrp_audio_rate_v1';
    var audioRate = 1;
    try { audioRate = parseFloat(localStorage.getItem(RATE_KEY)) || 1; } catch (e) {}
    var app = document.getElementById('app');
    var toastEl = document.getElementById('toast');

    var timer = null;
    var recorder = null;
    var chunks = [];
    var stream = null;
    var audioEl = null;
    var recordUrl = '';
    var recordBlob = null;
    var toastTimer = null;
    var audioContext = null;
    var analyser = null;
    var levelTimer = null;
    var levels = [];
    var recognition = null;
    var recognizedText = '';
    var recognizedInterim = '';
    var speechSupported = false;
    var speechOn = false;
    var speechError = '';

    var practice = null;
    var chainToQA = false;
    var lastIndex = { reading: -1, qa: -1, realReading: -1, realQA: -1 };

    function fmt(sec) {
        sec = Math.max(0, sec | 0);
        var m = Math.floor(sec / 60), s = sec % 60;
        return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
    }

    function esc(v) {
        return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }

    function toast(msg) {
        toastEl.textContent = msg;
        toastEl.classList.add('show');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(function () { toastEl.classList.remove('show'); }, 2200);
    }

    function grantAccess(code) {
        try {
            localStorage.setItem(ACCESS_KEY, JSON.stringify({ bound: true, activated: true, code: code, ts: Date.now() }));
        } catch (e) {}
    }

    function hasAccess() {
        try {
            var c = JSON.parse(localStorage.getItem(ACCESS_KEY) || 'null');
            return !!(c && c.activated);
        } catch (e) { return false; }
    }

    function normalizeCode(v) { return String(v || '').trim().toUpperCase(); }

    // 本地版：优先走服务端 /api/claim；若为离线/本地打开（无服务端），
    // 退化为本机校验：邀请码需 6 位以上字母数字，且同一台设备上不可重复占用。
    var USED_CODES_KEY = 'fltrp_used_codes_v1';
    function localClaim(code) {
        if (!/^[A-Z0-9]{4,32}$/.test(code)) {
            return { ok: false, message: '邀请码格式不正确，请核对后重试' };
        }
        var used = [];
        try { used = JSON.parse(localStorage.getItem(USED_CODES_KEY) || '[]'); } catch (e) { used = []; }
        if (!Array.isArray(used)) used = [];
        if (used.indexOf(code) >= 0) {
            return { ok: false, message: '该邀请码已在本机使用过，请输入新的邀请码' };
        }
        used.push(code);
        try { localStorage.setItem(USED_CODES_KEY, JSON.stringify(used)); } catch (e) {}
        return { ok: true, message: '验证成功', code: code };
    }

    function claimCode(v) {
        var code = normalizeCode(v);
        if (!code) return Promise.resolve({ ok: false, message: '请输入邀请码' });
        return fetch('/api/claim', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: code })
        }).then(function (r) {
            if (!r.ok) throw new Error('bad status');
            return r.json();
        }).then(function (d) {
            if (!d || typeof d.ok === 'undefined') throw new Error('bad body');
            return { ok: !!d.ok, message: d.message || '邀请码验证失败，请重试', code: code };
        }).catch(function () {
            return localClaim(code);
        });
    }

    function readRecords() {
        try {
            var list = JSON.parse(localStorage.getItem(FEEDBACK_KEY) || '[]');
            return Array.isArray(list) ? list : [];
        } catch (e) { return []; }
    }

    function saveRecord(rec) {
        try {
            var list = readRecords();
            rec.serial = list.length + 1;
            rec.ts = Date.now();
            list.push(rec);
            if (list.length > 50) list = list.slice(list.length - 50);
            localStorage.setItem(FEEDBACK_KEY, JSON.stringify(list));
        } catch (e) {}
        return rec;
    }

    function hasValidVoice(rec) {
        var a = rec && rec.acoustics;
        return !!(a && (a.activeMs || 0) >= 800 && (a.speechRatio || 0) >= 0.05);
    }

    // 数据化评价：按第 23 届外研社杯地区预赛官方评分维度组织。
    // 朗读 = 朗诵技能 50；问答 = 理解能力 20 + 思辨能力 20 + 语音语调 10。
    // 系统自动评价：可测维度给实测值对照；内容正确性与发音标准度无法自动判定，明确标注「请回听复核」，不编造主观评价。
    function feedbackFor(rec) {
        var elapsed = rec.elapsed || 0;
        var a = rec.acoustics;
        var c = rec.content;
        var voiced = hasValidVoice(rec);
        var dims = [];
        var varRatio = (a && a.avgRms > 0.001) ? a.rmsStd / a.avgRms : null;

        function metric(k, v, ref) { return { k: k, v: v, ref: ref || '—' }; }
        function voiceRows() {
            var rows = [];
            if (!a) return rows;
            rows.push(metric('录音总长', Math.round(a.totalMs / 1000) + ' 秒'));
            rows.push(metric('有效发声', Math.round(a.activeMs / 1000) + ' 秒'));
            rows.push(metric('发声占比', Math.round(a.speechRatio * 100) + '%', '≥60%'));
            rows.push(metric('长停顿(>0.4s)', a.pauseCount + ' 次', '≤3'));
            rows.push(metric('最长停顿', (a.longestPauseMs / 1000).toFixed(1) + ' 秒', '≤2.0'));
            if (voiced && varRatio !== null) rows.push(metric('音量波动', varRatio.toFixed(2), '≤0.80'));
            return rows;
        }

        if (rec.type === 'reading') {
            var rows = voiceRows();
            var target = Math.round(((rec.words || 120) / 110) * 60);
            rows.unshift(metric('用时', fmt(elapsed), '约 ' + fmt(target)));
            if (voiced && a && rec.words) {
                var wpm = Math.round(rec.words / Math.max(a.activeMs / 60000, 0.01));
                rows.push(metric('估算语速', wpm + ' 词/分', '≈110'));
            }
            if (voiced && c) {
                rows.push(metric('词汇覆盖率', Math.round(c.coverage * 100) + '%', '≥90%'));
                rows.push(metric('识别词数', c.heardWords + '/' + c.totalWords));
                rows.push(metric('疑似漏读', c.missingCount + ' 词', '0'));
            }
            dims.push({
                name: '朗诵技能', score: 50, rows: rows,
                standard: '语音、语调正确，语速适宜，朗读流畅',
                manual: '发音是否标准、重音与句末语调是否自然，系统无法自动判定，请回听录音复核；本维度的分数由录音客观信号自动折算。'
            });
        } else {
            var qaVoice = voiceRows();
            dims.push({
                name: '理解能力', score: 20,
                rows: qaVoice.filter(function (x) { return /有效发声|发声占比|录音总长/.test(x.k); }),
                standard: '对问题透彻理解，能准确归纳要点并回答问题；答题正确，条理清晰，语言得体',
                manual: '系统按「作答完整度」自动折算：有效发声时长与发声占比。内容是否切题、观点是否正确无法自动判定，请回听复核。'
            });
            dims.push({
                name: '思辨能力', score: 20,
                rows: qaVoice.filter(function (x) { return /长停顿|最长停顿|音量波动/.test(x.k); }),
                standard: '能够根据问题进行合理分析及回应，逻辑严谨，观点积极向上',
                manual: '系统按「表达层次」自动折算：分句停顿与卡壳情况。理由、例子与逻辑质量无法自动判定，请回听复核。'
            });
            var qaRows = voiceRows();
            qaRows.unshift(metric('用时', fmt(elapsed), '40″–90″'));
            dims.push({
                name: '语音语调', score: 10, rows: qaRows,
                standard: '语音、语调正确，语速适宜，语言流畅',
                manual: '发音与语调的正确性无法自动判定，请结合录音回放核对。'
            });
        }

        var note = voiced
            ? '本轮评价由系统自动生成：指标来自录音音量信号采样（每 100 毫秒）与浏览器语音转写比对；内容正确性、观点质量与发音标准度无法自动判定，系统不编造，请回听录音复核。'
            : '未检测到有效发声，语音类指标无数据；请检查麦克风后重新练习。系统不会对着未录音的作答给出评价。';
        return {
            voiced: voiced, dimensions: dims,
            missing: (voiced && c) ? c.sampleMissing : [],
            skipped: (voiced && c) ? c.likelySkipped : [],
            note: note
        };
    }

    // ---------------- 练习报告：按官方维度把客观数据折算为分数 ----------------
    var reportState = { tab: 'reading' };

    function num1(v) { return Math.round((v || 0) * 10) / 10; }

    function gradeInfo(score, full) {
        var p = full ? (score || 0) / full : 0;
        if (p >= 0.9) return { text: '优秀', cls: 'excellent' };
        if (p >= 0.75) return { text: '良好', cls: 'good' };
        if (p >= 0.6) return { text: '合格', cls: 'pass' };
        return { text: '待提升', cls: 'low' };
    }

    function structureCheck(text) {
        var t = String(text || '').toLowerCase();
        var words = normalizeWords(text).length;
        var respond = /\b(i think|i believe|in my opinion|as far as i|well|yes|no|should|must|it is important)\b/.test(t.slice(0, 180));
        var reason = /\b(because|since|the reason|first|firstly|one reason|as a result)\b/.test(t);
        var detail = /\b(for example|for instance|such as|like|when i|last year|my experience|\d+)\b/.test(t);
        var close = /\b(in conclusion|all in all|overall|in short|to sum up|so i think|therefore|finally)\b/.test(t);
        return { respond: respond, reason: reason, detail: detail, close: close, words: words };
    }

    function grammarCheck(text) {
        var t = String(text || '');
        var issues = [];
        if (/\bi are\b/i.test(t)) issues.push('I are → I am（主谓一致）');
        if (/\b(he|she) don't\b/i.test(t)) issues.push("he/she don't → doesn't（主谓一致）");
        if (/\bvery very\b/i.test(t)) issues.push('very very 重复，可删去一个');
        if (/\ba (apple|hour|umbrella|egg|old)\b/i.test(t)) issues.push('元音开头的词前应用 an');
        return issues;
    }

    function scoreFor(rec) {
        var r = {
            rec: rec, voiced: false, dims: [], total: 0, full: 0, coverage: null, wpm: null,
            missing: [], skipped: [], structure: null, grammar: [], suggestions: [], note: ''
        };
        if (!rec) { r.note = '本轮没有练习记录。'; return r; }
        if (!hasValidVoice(rec)) {
            r.note = '未检测到有效发声，本轮不评分。请检查麦克风后重新练习。';
            return r;
        }
        r.voiced = true;
        var a = rec.acoustics || {};
        var c = rec.content || null;
        r.coverage = (c && typeof c.coverage === 'number') ? c.coverage : null;
        r.missing = c ? (c.sampleMissing || []) : [];
        r.skipped = c ? (c.likelySkipped || []) : [];
        if (a.activeMs > 0) {
            if (rec.type === 'reading' && rec.words) r.wpm = Math.round(rec.words / (a.activeMs / 60000));
            else if (rec.transcript) r.wpm = Math.round(normalizeWords(rec.transcript).length / (a.activeMs / 60000));
        }
        var cov = r.coverage;
        var pauseFactor = Math.max(0.5, 1 - (a.pauseCount || 0) * 0.07);
        var ratioFactor = Math.min(1, (a.speechRatio || 0) / 0.6);
        var covText = cov === null ? '' : '；读对 ' + Math.round(cov * 100) + '%，已按比例扣分';
        function wpmFactor(target) {
            if (!r.wpm) return null;
            return Math.max(0.45, 1 - Math.abs(r.wpm - target) / target * 0.9);
        }
        function push(name, full, got, note) { r.dims.push({ name: name, full: full, got: got, note: note }); }
        if (rec.type === 'reading') {
            // 无语音转写时读音正确率无法核对，改由录音声学信号折算「朗读投入度」，系统自动给分、不空置。
            var rVar = (a.avgRms > 0.001) ? (a.rmsStd || 0) / a.avgRms : 0;
            var rRatioF = Math.min(1, (a.speechRatio || 0) / 0.6);
            var rPauseF = Math.max(0.5, 1 - (a.pauseCount || 0) * 0.1);
            var rVolF = Math.max(0.5, Math.min(1, 0.8 / Math.max(rVar, 0.1)));
            var rPron = num1(20 * (rRatioF * 0.45 + rPauseF * 0.35 + rVolF * 0.20));
            push('语音语调', 20, cov === null ? rPron : num1(20 * cov),
                cov === null
                    ? '未取得语音转写，读音正确率无法自动核对；本项按录音实测（发声占比 ' + Math.round((a.speechRatio || 0) * 100) + '%、长停顿 ' + (a.pauseCount || 0) + ' 次、音量波动 ' + rVar.toFixed(2) + '）折算「朗读投入度」，不代表发音正确'
                    : ('读对 ' + Math.round(cov * 100) + '%，已按比例扣分；发音与语调仍需结合录音复核'));
            var sf = wpmFactor(110);
            push('语速节奏', 15, sf === null ? null : num1(15 * sf * (cov === null ? 1 : cov)),
                (r.wpm ? '估算语速 ' + r.wpm + ' 词/分（参考约 110）' : '语速数据不足') + covText);
            push('朗读流畅', 15, num1(15 * (pauseFactor * 0.6 + ratioFactor * 0.4) * (cov === null ? 1 : cov)),
                '长停顿 ' + (a.pauseCount || 0) + ' 次、发声占比 ' + Math.round((a.speechRatio || 0) * 100) + '%' + covText);
            if (cov !== null && cov < 0.9) r.suggestions.push('跟读示范音频，补读漏掉的词：' + (r.missing.slice(0, 6).join('、') || '见正文红色标注'));
            if (r.wpm && r.wpm < 95) r.suggestions.push('语速偏慢，按示范音频的节奏分段跟读');
            if ((a.pauseCount || 0) > 3) r.suggestions.push('长停顿较多，先按意群断句，再连贯读一遍');
        } else {
            var hasTranscript = !!String(rec.transcript || '').trim();
            r.autoMode = !hasTranscript;
            var st = hasTranscript ? structureCheck(rec.transcript)
                : { respond: false, reason: false, detail: false, close: false, words: 0 };
            r.structure = st;
            r.grammar = grammarCheck(rec.transcript);
            var aSec = Math.max(0, (a.activeMs || 0) / 1000);
            var sr = a.speechRatio || 0;
            var pc = a.pauseCount || 0;
            var lpSec = (a.longestPauseMs || 0) / 1000;
            var varRatio = (a.avgRms > 0.001) ? (a.rmsStd || 0) / a.avgRms : 0;
            var ratioF = Math.min(1, sr / 0.6);
            var pauseF = Math.max(0.5, 1 - pc * 0.1);
            var volF = Math.max(0.5, Math.min(1, 0.8 / Math.max(varRatio, 0.1)));
            // 无转写时：四项全部来自录音信号，由系统自动判定，不需要学生勾选、不需要老师批改。
            var autoChecks = [
                { k: 'length', name: '作答充分', sub: '有效发声 ≥ 25 秒（实测 ' + aSec.toFixed(0) + ' 秒）', on: aSec >= 25 },
                { k: 'density', name: '表达连贯', sub: '发声占比 ≥ 60%（实测 ' + Math.round(sr * 100) + '%）', on: sr >= 0.6 },
                { k: 'segments', name: '分句层次', sub: '长停顿 1–4 次（实测 ' + pc + ' 次）', on: pc >= 1 && pc <= 4 },
                { k: 'fluency', name: '无长卡壳', sub: '最长停顿 ≤ 2.0 秒（实测 ' + lpSec.toFixed(1) + ' 秒）', on: lpSec <= 2.0 }
            ];
            r.autoChecks = hasTranscript ? null : autoChecks;
            if (hasTranscript) {
                var understood = (st.respond ? 8 : 0) + (st.reason ? 6 : 0) + (st.close ? 6 : 0);
                var thinking = (st.detail ? 10 : 0) + (st.reason ? 6 : 0) + (st.detail && st.reason ? 4 : 0);
                push('理解能力', 20, understood,
                    '依据语音转写自动检测：是否直接回应、给出理由、有收尾；理解深度仍需回听复核');
                push('思辨能力', 20, thinking,
                    '依据语音转写自动检测：是否有具体例子与理由；观点质量仍需回听复核');
            } else {
                // 系统按录音客观信号自动折算，不编造内容理解与观点质量评价。
                var understandingAuto = num1(20 * Math.min(1, aSec / 25) * (0.6 + 0.4 * ratioF));
                var segF = pc === 0 ? 0.55 : (pc <= 4 ? 1 : Math.max(0.5, 1 - (pc - 4) * 0.12));
                var longF = lpSec <= 2 ? 1 : Math.max(0.5, 1 - (lpSec - 2) * 0.2);
                var thinkingAuto = num1(20 * (0.45 * segF + 0.20 * longF + 0.35 * Math.min(1, aSec / 30)));
                push('理解能力', 20, understandingAuto,
                    '系统自动折算「作答完整度」：有效发声 ' + aSec.toFixed(0) + ' 秒、发声占比 ' + Math.round(sr * 100) + '%；未取得转写，不代表内容理解正确性');
                push('思辨能力', 20, thinkingAuto,
                    '系统自动折算「表达层次」：长停顿 ' + pc + ' 次、最长停顿 ' + lpSec.toFixed(1) + ' 秒、有效发声 ' + aSec.toFixed(0) + ' 秒；未取得转写，不代表观点质量');
            }
            var qSpeech = num1(10 * (ratioF * 0.45 + pauseF * 0.35 + volF * 0.20));
            push('语音语调', 10, qSpeech,
                '依据录音实测：发声占比 ' + Math.round(sr * 100) + '%、长停顿 ' + pc +
                ' 次、音量波动 ' + varRatio.toFixed(2) + '；发音与语调的正确性仍需回听核对');
            if (hasTranscript) {
                if (!st.respond) r.suggestions.push('第一句直接回答问题，别绕弯子');
                if (!st.reason) r.suggestions.push('补一句 because 说明理由');
                if (!st.detail) r.suggestions.push('加一个具体例子或个人经历');
                if (!st.close) r.suggestions.push('结尾用一句话总结收住');
            } else {
                var autoTips = {
                    length: '有效发声偏短，把答案展开到 25 秒以上，按「观点→理由→例子→收尾」说完整',
                    density: '中间空白偏多，尽量连贯说完，减少长时间静默',
                    segments: '长停顿过少或过多，建议按意群自然分句，形成清晰层次',
                    fluency: '出现较长卡壳，先想好再说，减少超过 2 秒的停顿'
                };
                autoChecks.forEach(function (it) { if (!it.on) r.suggestions.push(autoTips[it.k]); });
                r.suggestions.push('内容层面请回听录音自查：是否直接答题、给出理由与例子、结尾收住；系统不会在未取得转写时编造这类评价');
            }
        }
        r.dims.forEach(function (d) {
            if (d.got !== null) { r.total += d.got; r.full += d.full; }
        });
        r.total = num1(r.total);
        r.note = r.autoMode
            ? '本轮由系统自动评价：未取得语音转写，理解/思辨/语音语调均按录音客观信号折算（作答完整度、表达层次、语音流畅度）；内容正确性、观点质量与语法无法自动判定，系统不编造，请回听录音复核。'
            : '评分由录音音量信号与浏览器语音转写自动折算；发音、语调、理解深度与观点质量无法自动判定，请结合录音回放复核。';
        if (!r.suggestions.length) r.suggestions.push('整体完整，保持当前节奏，继续注意个别词的发音与语调');
        return r;
    }

    function buildReport() {
        var list = readRecords();
        var rr = null, qr = null, rAny = null, qAny = null;
        for (var i = list.length - 1; i >= 0; i--) {
            var rec = list[i];
            if (rec.type === 'reading') {
                if (!rAny) rAny = rec;
                if (!rr && hasValidVoice(rec)) rr = rec;
            } else {
                if (!qAny) qAny = rec;
                if (!qr && hasValidVoice(rec)) qr = rec;
            }
            if (rr && qr) break;
        }
        // 静音记录不生成评分；若某类只有静音记录，保留它以便提示，但报告分数来自最近一次有效发声。
        rr = rr || rAny;
        qr = qr || qAny;
        return {
            list: list, readingRec: rr, qaRec: qr,
            reading: rr ? scoreFor(rr) : null,
            qa: qr ? scoreFor(qr) : null
        };
    }

    function findEssayByTitle(title) {
        var found = null;
        ESSAYS.concat(REAL_ESSAYS).some(function (e) {
            if (e.title === title) { found = e; return true; }
            return false;
        });
        return found;
    }

    function highlightBody(body, missing, skipped) {
        var out = esc(body || '');
        (missing || []).forEach(function (w) {
            if (!w || w.length < 2) return;
            var safe = String(w).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            try {
                out = out.replace(new RegExp('\\b' + safe + '\\b', 'ig'), function (m) {
                    return '<span class="miss-word">' + m + '</span>';
                });
            } catch (e) {}
        });
        (skipped || []).forEach(function (s) {
            var e = esc(s);
            if (e && out.indexOf(e) >= 0) out = out.split(e).join('<span class="miss-phrase">' + e + '</span>');
        });
        return out;
    }

    function repDimsHtml(dims) {
        return dims.map(function (d) {
            var pct = d.got === null ? 0 : Math.round(d.got / d.full * 100);
            var cls = pct >= 85 ? 'hi' : (pct >= 60 ? 'mid' : 'lo');
            return '<div class="rep-dim"><div class="rep-dim-top"><span>' + esc(d.name) + '</span>' +
                '<span class="rep-dim-score">' + (d.got === null ? '未评分' : d.got) + ' / ' + d.full + '</span></div>' +
                '<div class="rep-bar"><span class="' + cls + '" style="width:' + pct + '%"></span></div>' +
                '<div class="rep-dim-note">' + esc(d.note) + '</div></div>';
        }).join('');
    }

    function repNextHtml(suggestions) {
        if (!suggestions || !suggestions.length) return '';
        return '<div class="rep-block"><div class="rep-block-title">下一步怎么练</div><ul class="rep-next">' +
            suggestions.map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('') + '</ul></div>';
    }

    function readingReportHtml(r) {
        if (!r || !r.voiced) {
            return '<div class="card state-card"><div class="state-title">本轮没有朗读评分</div>' +
                '<div class="state-desc">先完成一次英文朗读练习并保持有效发声</div>' +
                '<button class="btn" data-report-go="reading">去练习朗读</button></div>';
        }
        var rec = r.rec;
        var essay = findEssayByTitle(rec.title);
        var body = essay ? essay.body : '';
        var sentences = splitSentences(body);
        var marked = highlightBody(body, r.missing, r.skipped);
        var html = '<div class="rep-card"><div class="rep-item-head"><div class="rep-item-title">' + esc(rec.title || '英文朗读') + '</div>' +
            '<div class="rep-item-meta"><span class="badge">' + esc((essay && essay.source) || '预赛练习') + '</span>' +
            (rec.words ? ' · ' + rec.words + ' words' : '') + ' · 朗读</div></div>';
        if (body) html += '<div class="rep-essay">' + marked + '</div>';
        if ((r.missing.length || r.skipped.length)) {
            html += '<div class="rep-miss-note">红色删除线为疑似漏读词/句，依据浏览器语音转写比对，供跟读时重点核对。</div>';
        }
        html += '</div>';
        html += '<div class="rep-block"><div class="rep-block-title">评分维度</div>' + repDimsHtml(r.dims) + '</div>';
        if (body) {
            var demoUrl = (AUDIO_MAP && AUDIO_MAP.essayByTitle && AUDIO_MAP.essayByTitle[rec.title]) || '';
            var demoPlayer = demoUrl
                ? '<div class="inline-audio-row">' + inlineBtn('report-demo-' + (rec.title || 'x'), demoUrl, '示范朗读') +
                    '<span class="inline-audio-status"></span><span class="inline-audio-label">听整篇示范朗读</span></div>'
                : '<div class="rep-empty">这篇短文暂未找到配套示范音频</div>';
            html += '<div class="rep-demo"><button class="rep-demo-toggle" data-report-demo>示范朗读 · 按意群分句跟读 <span>展开</span></button>' +
                '<div class="rep-demo-play">' + demoPlayer + '</div>' +
                '<div class="rep-demo-body" hidden>' + sentences.map(function (s) {
                    return '<div class="rep-sent"><span>' + esc(s) + '</span></div>';
                }).join('') + '</div></div>';
        }
        html += repNextHtml(r.suggestions);
        return html;
    }

    function qaReportHtml(r) {
        if (!r || !r.voiced) {
            return '<div class="card state-card"><div class="state-title">本轮没有问答评分</div>' +
                '<div class="state-desc">先完成一次英文问答练习并保持有效发声</div>' +
                '<button class="btn" data-report-go="qa">去练习问答</button></div>';
        }
        var rec = r.rec;
        var st = r.structure || structureCheck(rec.transcript);
        var hasTranscript = !!String(rec.transcript || '').trim();
        var html = '<div class="rep-card"><div class="rep-item-head"><span class="rep-cat">' + esc(rec.cat || '观点类') + '</span>' +
            '<div class="rep-q-text">' + esc(rec.text || '') + '</div>' +
            (rec.cn ? '<div class="rep-q-cn">' + esc(rec.cn) + '</div>' : '') + '</div></div>';
        if (!hasTranscript) {
            var asrWhy = speechError === 'unsupported'
                ? '当前浏览器不支持语音识别（iOS Safari、微信内置浏览器均不支持），无法自动转写回答内容。'
                : (speechError === 'network'
                    ? '浏览器语音识别服务连接失败（原生识别需联网），本轮未取得转写。'
                    : (speechError === 'denied'
                        ? '语音识别权限被拒绝，本轮未取得转写。'
                        : '本轮未取得语音转写（浏览器不支持或识别未完成）。'));
            html += '<div class="rep-notice">' + asrWhy +
                '本轮评分、结构检测与提升建议已由系统依据录音客观信号自动生成，无需勾选、无需等待老师批改；内容正确性请回听录音复核。</div>';
        }
        if (hasTranscript) {
            var items = [
                { k: 'respond', name: '回应', sub: '第一句直接答 / 回应题目' },
                { k: 'reason', name: '展开一', sub: '说明理由（because…）/ 展开理由' },
                { k: 'detail', name: '细节', sub: '例子 / 经历 / 数字 / 具体细节' },
                { k: 'close', name: '收尾', sub: '感悟或总结收住 / 收尾' }
            ];
            html += '<div class="rep-block"><div class="rep-block-title">回答结构检查 <span class="rep-tag good">系统自动检测</span></div>' +
                items.map(function (it) {
                    var on = !!st[it.k];
                    return '<div class="rep-check"><span class="rep-check-icon ' + (on ? 'yes' : 'no') + '">' + (on ? '✓' : '○') + '</span>' +
                        '<span><b>' + it.name + '</b><em>' + it.sub + '</em></span></div>';
                }).join('') + '</div>';
        } else {
            html += '<div class="rep-block"><div class="rep-block-title">表达结构客观检测 <span class="rep-tag good">系统自动检测</span></div>' +
                (r.autoChecks || []).map(function (it) {
                    return '<div class="rep-check"><span class="rep-check-icon ' + (it.on ? 'yes' : 'no') + '">' + (it.on ? '✓' : '○') + '</span>' +
                        '<span><b>' + esc(it.name) + '</b><em>' + esc(it.sub) + '</em></span></div>';
                }).join('') + '</div>';
        }
        html += '<div class="rep-block"><div class="rep-block-title">评分维度</div>' + repDimsHtml(r.dims) + '</div>';
        if (hasTranscript) {
            html += '<div class="rep-block"><div class="rep-block-title">语法与表达批改 <span class="rep-tag ' + (r.grammar.length ? 'warn' : 'good') + '">' +
                (r.grammar.length ? '发现 ' + r.grammar.length + ' 处' : '没发现硬伤') + '</span></div>' +
                '<div class="rep-transcript">' + esc(rec.transcript) + '</div>' +
                (r.grammar.length ? '<ul class="rep-next">' + r.grammar.map(function (g) { return '<li>' + esc(g) + '</li>'; }).join('') + '</ul>' : '') +
                '<div class="rep-tip">规则库只检查高频硬伤（主谓一致、重复词、冠词等），不代表表达完全正确；更细的用词与逻辑问题建议对照题目再听一遍。</div></div>';
        } else {
            html += '<div class="rep-block"><div class="rep-block-title">语法与表达 <span class="rep-tag warn">系统不编造</span></div>' +
                '<div class="rep-transcript">未取得语音转写，语法正确性无法由音量信号判定，系统不生成批改结果。请回听录音，对照下面几点自查：</div>' +
                '<ul class="rep-next"><li>主谓是否一致（I am / he does…）</li><li>时态是否统一</li><li>元音开头的词前是否用 an</li><li>有没有重复的口头词（very very、and and…）</li></ul>' +
                '<div class="rep-tip">要拿到自动转写与基于文本的结构/语法检查，请在支持语音识别的浏览器（如 Chrome / Edge，且可联网）中练习；手机或微信内练习需改用服务端转写方案。</div></div>';
        }
        html += repNextHtml(r.suggestions);
        return html;
    }

    function reportHtml(data) {
        var rs = data.reading, qs = data.qa;
        var hasR = !!(rs && rs.voiced), hasQ = !!(qs && qs.voiced);
        if (!hasR && !hasQ) {
            return '<div class="card state-card"><div class="state-icon">✦</div>' +
                '<div class="state-title">还没有有效练习记录</div>' +
                '<div class="state-desc">完成一次朗读或问答并保持有效发声后，这里会生成自动评分报告</div>' +
                '<button class="btn" data-report-go="reading">去练习朗读</button></div>';
        }
        var total = num1((hasR ? rs.total : 0) + (hasQ ? qs.total : 0));
        // 分母固定为官方满分 100（朗读 50 + 问答 50），不因某维度未评分而缩水。
        var full = 100;
        var g = gradeInfo(total, full);
        var sec = (hasR ? (rs.rec.elapsed || 0) : 0) + (hasQ ? (qs.rec.elapsed || 0) : 0);
        var miss = hasR ? (rs.missing.length + rs.skipped.length) : 0;
        var summary = [];
        summary.push('本次 ' + total + ' 分：朗读 ' + (hasR ? rs.total : '未练') + ' 分，问答 ' + (hasQ ? qs.total : '未练') + ' 分。');
        if (hasR && rs.coverage !== null && rs.coverage >= 0.9) summary.push('朗读整体完整、节奏稳定。');
        if (hasR && rs.wpm && rs.wpm < 95) summary.push('朗读语速偏慢，可再跟读一遍。');
        if (hasQ && !qs.autoMode && qs.structure && !qs.structure.detail) summary.push('问答建议补一个具体例子或经历。');
        if (hasQ && !qs.autoMode && qs.structure && qs.structure.detail) summary.push('问答已有具体细节，可再深化一层分析。');
        if (hasQ && qs.autoMode) summary.push('问答按录音客观信号自动折算表达完整度与层次，内容正确性请回听复核。');
        if (!hasR || !hasQ) summary.push('另一模块尚未练习，本轮不生成该部分分数。');
        var html = '<div class="rep-hero"><div class="rep-hero-top"><span class="rep-hero-label">本轮自动评分</span>' +
            '<span class="rep-grade ' + g.cls + '">' + g.text + '</span></div>' +
            '<div class="rep-hero-main"><div class="rep-big">' + total + '<small> / ' + full + '</small></div>' +
            '<div class="rep-split"><div><b>' + (hasR ? rs.total : '—') + '</b><small> / 50 英文朗读</small></div>' +
            '<div><b>' + (hasQ ? qs.total : '—') + '</b><small> / 50 英文问答</small></div></div></div>' +
            '<div class="rep-hero-meta"><span>' + Math.round(sec) + ' 秒作答</span>' +
            '<span class="rep-chip ' + (miss ? 'warn' : 'good') + '">' + (miss ? '发现 ' + miss + ' 处疑似漏读' : '未产生错题') + '</span></div>' +
            '<div class="rep-summary">' + esc(summary.join('')) + '</div></div>';
        html += '<div class="tabs rep-tabs"><button class="tab ' + (reportState.tab === 'reading' ? 'active' : '') + '" data-report-tab="reading">朗读解析 ' + (hasR ? rs.total : '—') + ' 分</button>' +
            '<button class="tab ' + (reportState.tab === 'qa' ? 'active' : '') + '" data-report-tab="qa">问答解析 ' + (hasQ ? qs.total : '—') + ' 分</button></div>';
        html += reportState.tab === 'reading' ? readingReportHtml(rs) : qaReportHtml(qs);
        html += '<div class="rep-foot">' + esc(hasR ? rs.note : qs.note) + '</div>';
        return html;
    }

    function bindReport(root) {
        root = root || app;
        Array.prototype.forEach.call(root.querySelectorAll('[data-report-tab]'), function (b) {
            if (b.__bound) return;
            b.__bound = true;
            b.addEventListener('click', function () {
                reportState.tab = b.getAttribute('data-report-tab');
                var wrap = root.querySelector('#reportWrap') || root;
                wrap.innerHTML = reportHtml(buildReport());
                bindReport(wrap);
            });
        });
        Array.prototype.forEach.call(root.querySelectorAll('[data-report-demo]'), function (b) {
            if (b.__bound) return;
            b.__bound = true;
            b.addEventListener('click', function () {
                var body = b.nextElementSibling;
                var opening = body.hasAttribute('hidden');
                if (opening) body.removeAttribute('hidden'); else body.setAttribute('hidden', '');
                b.querySelector('span').textContent = opening ? '收起' : '展开';
            });
        });
        Array.prototype.forEach.call(root.querySelectorAll('[data-speak]'), function (b) {
            if (b.__bound) return;
            b.__bound = true;
            b.addEventListener('click', function () { speakWord(b.getAttribute('data-speak')); });
        });
        Array.prototype.forEach.call(root.querySelectorAll('[data-report-go]'), function (b) {
            if (b.__bound) return;
            b.__bound = true;
            b.addEventListener('click', function () { go(b.getAttribute('data-report-go')); });
        });
    }

    function feedbackHtml(rec, brief) {
        var f = feedbackFor(rec);
        var html = '<div class="feedback-card"><div class="feedback-head"><span class="feedback-title">数据化评价</span>' +
            '<span class="feedback-badge">' + (rec.type === 'reading' ? '英文朗读 · 50 分' : '英文问答 · 50 分') + '</span></div>';
        f.dimensions.forEach(function (d) {
            html += '<div class="dim-card"><div class="dim-head"><span class="dim-name">' + esc(d.name) +
                '</span><span class="dim-score">' + d.score + ' 分</span></div>' +
                '<div class="dim-standard">' + esc(d.standard) + '</div>';
            if (d.rows.length) {
                html += '<div class="metric-table"><div class="metric-row metric-head"><span>指标</span><span>实测</span><span>参考</span></div>';
                d.rows.forEach(function (r) {
                    html += '<div class="metric-row"><span class="metric-k">' + esc(r.k) + '</span>' +
                        '<span class="metric-v">' + esc(r.v) + '</span>' +
                        '<span class="metric-ref">' + esc(r.ref) + '</span></div>';
                });
                html += '</div>';
            } else {
                html += '<div class="dim-empty">该项以录音客观信号自动折算，内容正确性请回听复核。</div>';
            }
            html += '<div class="dim-manual">' + esc(d.manual) + '</div></div>';
        });
        if (!brief) {
            if (f.missing.length) {
                html += '<div class="feedback-section"><span class="feedback-label warn">疑似漏读词</span>' +
                    '<div class="feedback-text">' + esc(f.missing.join('、')) + '</div></div>';
            }
            if (f.skipped.length) {
                html += '<div class="feedback-section"><span class="feedback-label warn">疑似漏读句</span>' +
                    '<div class="feedback-text">' + f.skipped.map(function (s, i) { return esc('（' + (i + 1) + '）' + s); }).join('<br>') + '</div></div>';
            }
        }
        return html + '<div class="feedback-note">' + esc(f.note) + '</div></div>';
    }

    function feedbackText(rec) {
        var f = feedbackFor(rec);
        var rows = ['数据化评价（' + (rec.type === 'reading' ? '英文朗读' : '英文问答') + '）'];
        f.dimensions.forEach(function (d) {
            rows.push('', '【' + d.name + ' · ' + d.score + ' 分】官方标准：' + d.standard);
            d.rows.forEach(function (r) {
                rows.push('  ' + r.k + '：' + r.v + (r.ref !== '—' ? '（参考 ' + r.ref + '）' : ''));
            });
            rows.push('  说明：' + d.manual);
        });
        if (f.missing.length) rows.push('', '疑似漏读词：' + f.missing.join('、'));
        if (f.skipped.length) rows.push('疑似漏读句：' + f.skipped.join(' / '));
        rows.push('', f.note);
        return rows.join('\n');
    }

    function copyText(text, successMsg) {
        function fallback() {
            var ta = document.createElement('textarea');
            ta.value = text;
            ta.setAttribute('readonly', '');
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            try { document.execCommand('copy'); toast(successMsg); }
            catch (e) { toast('复制失败，请长按选择文字'); }
            document.body.removeChild(ta);
        }
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(function () { toast(successMsg); }).catch(fallback);
        } else {
            fallback();
        }
    }

    function copyFeedback(rec) {
        copyText(feedbackText(rec), '反馈已复制，可直接粘贴');
    }

    function inviteLink() {
        var current = new URLSearchParams(location.search || '');
        var share = current.get('sharecode') || SHARE_CODE;
        var parts = [];
        if (share) parts.push('sharecode=' + encodeURIComponent(share));
        return location.origin + location.pathname + (parts.length ? '?' + parts.join('&') : '');
    }

    function copyInviteLink() {
        copyText(inviteLink(), '邀请链接已复制，好友打开后需自行输入新邀请码');
    }

    function parseRoute() {
        var raw = (location.hash || '').replace(/^#\/?/, '');
        var parts = raw.split('?');
        return { path: parts[0] || 'gate', params: new URLSearchParams(parts[1] || '') };
    }

    function go(path, params) {
        var qs = '';
        if (params) {
            var pairs = [];
            Object.keys(params).forEach(function (k) {
                if (params[k] !== undefined && params[k] !== null && params[k] !== '') {
                    pairs.push(encodeURIComponent(k) + '=' + encodeURIComponent(params[k]));
                }
            });
            qs = pairs.join('&');
        }
        var target = '#/' + path + (qs ? '?' + qs : '');
        if (location.hash === target) render();
        else location.hash = target;
    }

    function cleanup() {
        if (timer) { clearInterval(timer); timer = null; }
        if (levelTimer) { clearInterval(levelTimer); levelTimer = null; }
        stopSpeechRecognition();
        recognizedText = '';
        if (recorder && recorder.state !== 'inactive') { try { recorder.stop(); } catch (e) {} }
        recorder = null; chunks = [];
        if (stream) { try { stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {} stream = null; }
        if (audioContext) { try { audioContext.close(); } catch (e) {} audioContext = null; }
        analyser = null; levels = [];
        if (audioEl) { try { audioEl.pause(); } catch (e) {} audioEl = null; }
        stopDemoAudio();
        recordUrl = '';
        recordBlob = null;
    }

    function on(id, evt, fn) {
        var el = document.getElementById(id);
        if (el) el.addEventListener(evt, fn);
    }

    function topbar(label, progress, backTo) {
        return '<div class="topbar">' +
            '<button class="back" id="backBtn">‹ 返回</button>' +
            '<span class="top-label">' + esc(label) + '</span>' +
            '<span class="top-progress">' + esc(progress || '') + '</span>' +
            '</div>';
    }

    function bindBack(fallback) {
        on('backBtn', 'click', function () {
            var ref = document.referrer;
            if (ref && ref.indexOf(location.origin) >= 0 && history.length > 1) history.back();
            else go(fallback || 'home');
        });
    }

    function render() {
        cleanup();
        var route = parseRoute();
        var path = route.path;
        if (path === 'review') { go('home'); return; }
        if (path !== 'gate' && !hasAccess()) { go('gate'); return; }
        if (path === 'gate') renderGate(route.params);
        else if (path === 'home') renderHome();
        else if (path === 'bank') renderBank();
        else if (path === 'real') renderReal();
        else if (path === 'feedback') renderFeedback();
        else if (path === 'audio') renderBank();
        else if (path === 'reading') renderPractice('reading', route.params);
        else if (path === 'qa') renderPractice('qa', route.params);
        else go('home');
    }

    function renderGate(params) {
        var topParams = new URLSearchParams(location.search || '');
        var legacy = params.get('code') || topParams.get('code');
        var warning = legacy ? '邀请码需自行输入，请向组织者获取一个新的邀请码' : '';
        app.innerHTML =
            '<div class="hero">' +
            '<div class="brand-row"><span class="brand-mark">FLTRP</span><span class="brand-sub">外研社杯 · 地区预赛</span></div>' +
            '<span class="hero-eyebrow">第 23 届</span>' +
            '<span class="hero-title">模拟练习系统</span>' +
            '<span class="hero-desc">邀请码验证 · 一码一次 · 即刻进入</span>' +
            '</div>' +
            '<div class="card state-card">' +
            '<div class="state-icon">✦</div>' +
            '<div class="state-title">输入邀请码开始练习</div>' +
            '<div class="state-desc">每个邀请码只能使用一次，验证成功后本机长期免输入</div>' +
            '<div class="code-field"><input id="codeInput" placeholder="请输入新邀请码" autocomplete="off" value=""><span class="code-toggle" id="toggleCode">显示</span></div>' +
            (legacy ? '<span class="error-text">' + esc(warning) + '</span>' : '') +
            '<button class="btn" id="enterBtn">验证并进入</button>' +
            '<button class="btn ghost" id="copyLinkBtn">复制邀请链接</button>' +
            '<span class="hint">链接不携带邀请码，分享给好友后，好友也需要输入自己的新邀请码</span>' +
            '</div>';
        on('toggleCode', 'click', function () {
            var input = document.getElementById('codeInput');
            var showing = input.type === 'text';
            input.type = showing ? 'password' : 'text';
            document.getElementById('toggleCode').textContent = showing ? '显示' : '隐藏';
        });
        function submit() {
            var btn = document.getElementById('enterBtn');
            if (btn.disabled) return;
            btn.disabled = true;
            btn.textContent = '验证中…';
            claimCode(document.getElementById('codeInput').value).then(function (result) {
                btn.disabled = false;
                btn.textContent = '验证并进入';
                if (!result.ok) {
                    var old = document.querySelector('.error-text');
                    if (old) old.remove();
                    var div = document.createElement('span');
                    div.className = 'error-text';
                    div.textContent = result.message;
                    document.getElementById('enterBtn').before(div);
                    return;
                }
                grantAccess(result.code);
                toast('验证成功');
                go('home');
            });
        }
        on('enterBtn', 'click', submit);
        on('copyLinkBtn', 'click', copyInviteLink);
        on('codeInput', 'keydown', function (e) { if (e.key === 'Enter') submit(); });
    }

    function moduleCard(icon, cls, title, tag, tagCls, desc, meta, path) {
        return '<button class="module" data-path="' + path + '">' +
            '<span class="module-icon ' + cls + '">' + icon + '</span>' +
            '<span class="module-body">' +
            '<span class="module-head"><span class="module-title">' + title + '</span><span class="tag ' + tagCls + '">' + tag + '</span></span>' +
            '<span class="module-desc">' + desc + '</span>' +
            '<span class="module-meta">' + meta + '</span>' +
            '</span><span class="arrow">›</span></button>';
    }

    function homeStats() {
        var list = readRecords();
        var wrong = 0, best = 0, bestCount = 0;
        list.forEach(function (r) {
            var weak = false;
            if (r.content && ((r.content.missingCount || 0) > 0 || (r.content.likelySkipped || []).length > 0)) weak = true;
            if (r.type === 'qa' && r.transcript) {
                var st = structureCheck(r.transcript);
                if (!st.respond || !st.reason || !st.detail || !st.close) weak = true;
            }
            if (weak) wrong++;
            if (hasValidVoice(r)) {
                var s = scoreFor(r);
                if (s.full > 0) {
                    var pct = Math.round(s.total / s.full * 100);
                    if (pct > best) { best = pct; bestCount = 1; }
                }
            }
        });
        return { count: list.length, wrong: wrong, best: best, bestCount: bestCount };
    }

    function daysToFinal() {
        var end = new Date(2026, 11, 27);
        var now = new Date();
        now.setHours(0, 0, 0, 0);
        return Math.max(0, Math.ceil((end - now) / 86400000));
    }

    function greetText() {
        var h = new Date().getHours();
        if (h < 6) return '夜深了';
        if (h < 11) return '早上好';
        if (h < 14) return '中午好';
        if (h < 18) return '下午好';
        return '晚上好';
    }

    function renderHome() {
        var readingTotal = ESSAYS.length + REAL_ESSAYS.length;
        var qaTotal = QUESTIONS.length + REAL_QUESTIONS.length;
        var st = homeStats();
        var days = daysToFinal();
        app.innerHTML =
            '<div class="hero">' +
            '<div class="brand-row"><span class="brand-mark">FLTRP</span><span class="brand-sub">外研社杯 · 地区预赛</span></div>' +
            '<span class="hero-eyebrow">第 23 届</span>' +
            '<span class="hero-title">外研社杯地区预赛<br>模拟练习系统</span>' +
            '<span class="hero-desc">还原真实赛制 · 随机抽题 · 计时录音 · 即时回放</span>' +
            '<span class="hero-desc">题库已收录地区复赛练习与真题回忆版</span>' +
            '</div>' +
            '<div class="dash-greet">' + esc(greetText()) + '</div>' +
            '<div class="card countdown-card"><div class="cd-label">距预赛结束还有</div>' +
            '<div class="cd-right"><span class="cd-num">' + days + '</span><span class="cd-unit">天</span></div>' +
            '<div class="cd-sub">11/23 – 12/27 · 有时间就多练两套</div></div>' +
            '<div class="card today-card"><div class="today-head"><span class="today-title">第 23 届「外研社杯」全国中学生外语素养大赛</span></div>' +
            '<button class="today-rule" id="homeRuleBtn"><span>赛制与评分</span><span class="today-rule-sub">官方标准 · 满分 100</span><span class="today-arrow">→</span></button>' +
            '<div class="today-steps"><div><b>60″</b><span>准备</span></div><div><b>120″</b><span>朗读</span></div>' +
            '<div><b>90″</b><span>构思</span></div><div><b>90″</b><span>作答</span></div></div>' +
            '<button class="btn" id="homeStartBtn">开始练习</button>' +
            '<button class="today-pick" id="homePickBtn">自选篇目 / 题目（1–' + (readingTotal + qaTotal) + '）<span>→</span></button>' +
            '</div>' +
            '<div class="dash-stats"><button class="stat-card" id="homeWrongBtn"><span class="stat-label">错题集</span>' +
            '<span class="stat-num">' + st.wrong + '<small> 条</small></span><span class="stat-sub">朗读漏读与问答薄弱项</span></button>' +
            '<button class="stat-card" id="homeRecordBtn"><span class="stat-label">练习记录</span>' +
            '<span class="stat-num">' + st.count + '<small> 次</small></span><span class="stat-sub">' + (st.count ? '最好 ' + st.best + ' 分' : '完成练习后生成评分') + '</span></button></div>' +
            '<div class="section-label">选择练习模块</div>' +
            moduleCard('≡', 'icon-bank', '全部题库', '音频+文字版', 'bank', '浏览全部短文、真题与真题答案，音频与文字版逐条对照（不跳转练习）', readingTotal + ' 篇短文 · ' + qaTotal + ' 道题目 · 16 条答案', 'bank') +
            moduleCard('A', 'icon-reading', '英文朗读', '练习模块', 'reading', '随机抽取短文，1 分钟准备，2 分钟内完成朗读练习', ESSAYS.length + ' 篇短文 · 1′ 准备 / 2′ 朗读', 'reading') +
            moduleCard('B', 'icon-qa', '英文问答', '练习模块', 'qa', '随机抽取问题，30 秒准备，1.5 分钟内即兴作答', QUESTIONS.length + ' 道题目 · 30″ 准备 / 1.5′ 回答', 'qa') +
            moduleCard('★', 'icon-real', '真题演练', '考生回忆版', 'real', '问答真题与朗诵真题，还原真实考题进行练习', (REAL_QUESTIONS.length + REAL_ESSAYS.length) + ' 道真题 · 单独板块练习', 'real') +
            moduleCard('评', 'icon-bank', '练习报告', '系统自动评价', 'feedback', '按官方维度查看朗读/问答评分、解析、提升建议与历次记录，练习结束即时出分', '总分 100 · 朗读 50 · 问答 50 · 客观数据', 'feedback') +
            '<button class="btn ghost" id="copyLinkHomeBtn">复制邀请链接</button>' +
            '<div class="section-label">赛制速览</div>' +
            '<div class="card rules-card">' +
            '<div class="rule-row"><span class="rule-step">1</span><span class="rule-text">线上随机抽题，进入准备倒计时</span></div><div class="rule-line"></div>' +
            '<div class="rule-row"><span class="rule-step">2</span><span class="rule-text">准备结束后系统自动开始录音</span></div><div class="rule-line"></div>' +
            '<div class="rule-row"><span class="rule-step">3</span><span class="rule-text">限时内完成作答，提交并回放练习</span></div>' +
            '</div>' +
            '<div class="card score-card"><div class="score-head"><span class="score-title">评分标准参考</span><span class="score-badge">官方</span></div>' +
            '<div class="score-dim">英文朗读 · 50 分</div><div class="score-content">朗读技能：语音、语调正确，语速适宜，朗读流畅</div>' +
            '<div class="score-dim" style="margin-top:10px">英文问答 · 50 分</div>' +
            '<div class="score-content">理解能力 20 分：透彻理解、准确归纳、条理清晰、语言得体</div>' +
            '<div class="score-content">思辨能力 20 分：合理分析回应、逻辑严谨、观点积极</div>' +
            '<div class="score-content">语音语调 10 分：发音正确、语速适宜、语言流畅</div>' +
            '<div class="score-note">练习结束后由系统按录音信号自动评分并生成提升建议；内容正确性与发音标准度请回听录音复核。</div></div>' +
            '<span class="footer-note">本系统为模拟练习用途 · 题库依据预赛练习库与地区复赛题库整理</span>';
        Array.prototype.forEach.call(document.querySelectorAll('.module'), function (el) {
            el.addEventListener('click', function () { go(el.getAttribute('data-path')); });
        });
        on('copyLinkHomeBtn', 'click', copyInviteLink);
        on('homeRuleBtn', 'click', function () {
            var el = document.querySelector('.score-card');
            if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        });
        on('homeStartBtn', 'click', function () { go('reading'); });
        on('homePickBtn', 'click', function () { go('bank'); });
        on('homeWrongBtn', 'click', function () { reportState.tab = 'reading'; go('feedback'); });
        on('homeRecordBtn', 'click', function () { go('feedback'); });
    }

    var bankState = { tab: 'all', keyword: '', source: '全部' };

    function bankItems() {
        if (!AUDIO_MANIFEST) return [];
        var map = { essay: 'essays', question: 'questions', answer: 'answers' };
        if (bankState.tab === 'all') {
            return []
                .concat((AUDIO_MANIFEST.essays || []).map(function (x) { return Object.assign({ _kind: 'essay' }, x); }))
                .concat((AUDIO_MANIFEST.questions || []).map(function (x) { return Object.assign({ _kind: 'question' }, x); }))
                .concat((AUDIO_MANIFEST.answers || []).map(function (x) { return Object.assign({ _kind: 'answer' }, x); }));
        }
        return (AUDIO_MANIFEST[map[bankState.tab]] || []).map(function (x) {
            return Object.assign({ _kind: bankState.tab }, x);
        });
    }

    function filteredBankItems() {
        var all = bankItems();
        var kw = bankState.keyword.trim().toLowerCase();
        var src = bankState.source;
        return all.filter(function (it) {
            if (src === '1205 更新' || src === '1207 更新') {
                if ((it.tag || '') !== src.slice(0, 4)) return false;
            }
            else if (src !== '全部' && (it.source || '') !== src) return false;
            if (!kw) return true;
            return (it.title || '').toLowerCase().indexOf(kw) >= 0 ||
                (it.text || '').toLowerCase().indexOf(kw) >= 0 ||
                (it.cat || '').toLowerCase().indexOf(kw) >= 0;
        });
    }

    function renderBank() {
        var meta = {
            all: { label: '全部内容', desc: '全部短文、题目、真题答案 · 音频版 + 文字版逐条对照', ph: '搜索标题 / 题干 / 答案' },
            essay: { label: '英文短文', desc: '全部短文 · 音频版 + 文字版逐篇对照', ph: '搜索短文标题 / 原文' },
            question: { label: '英文题目', desc: '全部题目 · 音频版 + 文字版逐题对照', ph: '搜索题干 / 分类' },
            answer: { label: '真题答案', desc: '真题参考答案 · 音频版 + 文字版逐题对照', ph: '搜索题干 / 答案' }
        }[bankState.tab];
        app.innerHTML = topbar('全部题库', '', 'home') +
            '<div class="hero audio-hero"><span class="hero-eyebrow">题库合集</span>' +
            '<span class="hero-title">全部题库</span>' +
            '<span class="hero-desc">音频版 + 文字版收录合集 · 仅浏览与收听，练习请从首页 A / B 模块进入</span></div>' +
            '<div class="tabs">' +
            '<button class="tab ' + (bankState.tab === 'all' ? 'active' : '') + '" id="tabBankAll">全部内容</button>' +
            '<button class="tab ' + (bankState.tab === 'essay' ? 'active' : '') + '" id="tabBankEssay">英文短文</button>' +
            '<button class="tab ' + (bankState.tab === 'question' ? 'active' : '') + '" id="tabBankQuestion">英文题目</button>' +
            '<button class="tab ' + (bankState.tab === 'answer' ? 'active' : '') + '" id="tabBankAnswer">真题答案</button></div>' +
            '<div class="audio-tip">' + meta.desc + '；点播放键（标题左侧）听示范，下方文字版中带音标的彩色单词可点击听读音。</div>' +
            rateBarHtml() +
            '<div class="filter-row"><input id="bankSearch" placeholder="' + meta.ph + '" value="' + esc(bankState.keyword) + '">' +
            '<select id="bankSource"><option>全部</option><option>预赛练习</option><option>复赛题库</option><option>复赛真题</option><option>1205 更新</option><option>1207 更新</option></select></div>' +
            '<div class="list" id="bankList"><div class="empty">加载中…</div></div>' +
            '<div class="audio-foot">全部题库仅提供浏览与音频收听。模拟练习请从首页「英文朗读 A」与「英文问答 B」进入。</div>';
        bindRateBar(app);
        document.getElementById('bankSource').value = bankState.source;
        bindBack('home');
        on('tabBankAll', 'click', function () { stopDemoAudio(); bankState.tab = 'all'; bankState.keyword = ''; bankState.source = '全部'; renderBank(); });
        on('tabBankEssay', 'click', function () { stopDemoAudio(); bankState.tab = 'essay'; bankState.keyword = ''; bankState.source = '全部'; renderBank(); });
        on('tabBankQuestion', 'click', function () { stopDemoAudio(); bankState.tab = 'question'; bankState.keyword = ''; bankState.source = '全部'; renderBank(); });
        on('tabBankAnswer', 'click', function () { stopDemoAudio(); bankState.tab = 'answer'; bankState.keyword = ''; bankState.source = '全部'; renderBank(); });
        on('bankSearch', 'input', function (e) { bankState.keyword = e.target.value; renderBankList(); });
        on('bankSource', 'change', function (e) { bankState.source = e.target.value; renderBankList(); });
        loadAudioManifest().then(function () { renderBankList(); });
    }

    function renderBankList() {
        var box = document.getElementById('bankList');
        if (!box) return;
        var list = filteredBankItems();
        if (!list.length) { box.innerHTML = '<div class="empty">没有匹配的内容</div>'; return; }
        var groupNames = { essay: '英文短文', question: '英文题目', answer: '真题答案' };
        var counts = {}, counters = {}, lastKind = '';
        list.forEach(function (it) {
            var k = it._kind || bankState.tab;
            counts[k] = (counts[k] || 0) + 1;
        });
        box.innerHTML = list.map(function (it, i) {
            var kind = it._kind || bankState.tab;
            counters[kind] = (counters[kind] || 0) + 1;
            var section = '';
            if (bankState.tab === 'all' && kind !== lastKind) {
                section = '<div class="bank-section-title">' + groupNames[kind] + '（' + counts[kind] + '）</div>';
                lastKind = kind;
            }
            var meta = [];
            meta.push('<span class="badge">' + esc(it.source || '题库') + '</span>');
            if (it.source === '复赛真题') meta.push('<span class="badge real">真题</span>');
            if (it.tag === '1205' || it.tag === '1207') meta.push('<span class="badge v' + it.tag + '">' + it.tag + ' 更新</span>');
            if (!it.audio) meta.push('<span>暂无示范音频</span>');
            if (kind === 'essay') {
                if (it.words_count) meta.push('<span>' + it.words_count + ' words</span>');
                meta.push('<span>' + (it.words || []).length + ' 个难词标注</span>');
            }
            var label = kind === 'answer' ? '第 ' + it.id + ' 题答案' : kind === 'essay' ? '短文 ' + counters[kind] : '第 ' + it.id + ' 题';
            return section +
                '<div class="audio-item" data-key="' + i + '">' +
                '<div class="audio-row">' +
                '<button class="play-btn' + (it.audio ? '' : ' no-audio') + '" data-bank-play="' + i + '" aria-label="' + (it.audio ? '播放' : '暂无示范音频') + '">' + (it.audio ? '▶' : '·') + '</button>' +
                '<div class="audio-info"><div class="audio-title">' + esc(label) + ' · ' + esc(it.title) + '</div>' +
                '<div class="audio-meta">' + meta.join('') + '</div></div></div>' +
                '<div class="bank-player" id="bank-player-' + i + '"><span class="audio-loading">点左侧播放键开始</span></div>' +
                '<div class="audio-text">' + (it.html || esc(it.text || '')) + '</div>' +
                (it.cn ? '<div class="cn-translation">' +
                    '<button class="cn-toggle" data-cn-toggle="' + i + '">展开中文翻译 ▾</button>' +
                    '<div class="cn-body" id="cn-body-' + i + '" hidden>' + esc(it.cn) + '</div>' +
                    '</div>' : '') +
                '</div>';
        }).join('');
        Array.prototype.forEach.call(box.querySelectorAll('.play-btn'), function (btn) {
            btn.addEventListener('click', function (e) {
                e.stopPropagation();
                toggleBankAudio(parseInt(btn.getAttribute('data-bank-play'), 10), btn);
            });
        });
        Array.prototype.forEach.call(box.querySelectorAll('.cn-toggle'), function (btn) {
            btn.addEventListener('click', function () {
                var body = document.getElementById('cn-body-' + btn.getAttribute('data-cn-toggle'));
                if (!body) return;
                var opening = body.hidden;
                body.hidden = !opening;
                btn.textContent = opening ? '收起中文翻译 ▴' : '展开中文翻译 ▾';
                btn.classList.toggle('open', opening);
            });
        });
        bindInlineButtons(box);
    }

    function toggleBankAudio(index, btn) {
        var list = filteredBankItems();
        var it = list[index];
        if (!it) return;
        if (!it.audio) { toast('这条暂无示范音频'); return; }
        if (demoAudio && audioState.current === it.audio) {
            stopDemoAudio();
            renderBankList();
            return;
        }
        stopDemoAudio();
        var player = document.getElementById('bank-player-' + index);
        if (!player) return;
        player.innerHTML = '<span class="audio-loading">加载中…</span>';
        var audio = new Audio(it.audio);
        try { audio.playbackRate = audioRate; } catch (e) {}
        demoAudio = audio;
        audioState.current = it.audio;
        audio.preload = 'auto';
        audio.oncanplay = function () { player.innerHTML = '<div class="audio-bar"><span>▶ 正在播放</span><span>' + fmtDur(audio.duration) + '</span></div>'; };
        audio.onended = function () { player.innerHTML = '<div class="audio-bar"><span>播放完毕</span><span>点击可重听</span></div>'; };
        audio.onerror = function () { player.innerHTML = '<span class="audio-loading">音频加载失败，请重试</span>'; };
        var play = function () {
            audio.play().then(function () {
                Array.prototype.forEach.call(document.querySelectorAll('.play-btn'), function (b) { b.textContent = '▶'; b.classList.remove('playing'); });
                if (btn) { btn.textContent = '❚❚'; btn.classList.add('playing'); }
            }).catch(function () { player.innerHTML = '<span class="audio-loading">无法播放，请检查网络</span>'; });
        };
        if (audio.readyState >= 2) play();
        else audio.addEventListener('canplay', play, { once: true });
    }

    function renderReal() {
        var readingCount = REAL_ESSAYS.length, qaCount = REAL_QUESTIONS.length;
        app.innerHTML = topbar('真题演练', '', 'home') +
            '<div class="hero"><span class="hero-eyebrow">考生回忆版</span><span class="hero-title">真题演练</span>' +
            '<span class="hero-desc">' + qaCount + ' 道问答真题 + ' + readingCount + ' 篇朗诵真题</span></div>' +
            '<button class="module" id="realReading"><span class="module-icon icon-real">A</span><span class="module-body">' +
            '<span class="module-head"><span class="module-title">朗诵真题</span></span>' +
            '<span class="module-desc">1 分钟准备，2 分钟内完成朗读</span></span><span class="arrow">›</span></button>' +
            '<button class="module" id="realQA"><span class="module-icon icon-qa">B</span><span class="module-body">' +
            '<span class="module-head"><span class="module-title">问答真题</span></span>' +
            '<span class="module-desc">30 秒准备，1.5 分钟内即兴作答</span></span><span class="arrow">›</span></button>' +
            '<button class="btn ghost" id="realHome">返回首页</button>';
        bindBack('home');
        on('realReading', 'click', function () { go('reading', { real: '1' }); });
        on('realQA', 'click', function () { go('qa', { real: '1' }); });
        on('realHome', 'click', function () { go('home'); });
    }

    // ---------------- 示例音频板块 ----------------
    function loadAudioManifest() {
        if (AUDIO_MANIFEST) return Promise.resolve(AUDIO_MANIFEST);
        if (window.FLTRP_AUDIO_MANIFEST) {
            AUDIO_MANIFEST = window.FLTRP_AUDIO_MANIFEST;
            return Promise.resolve(AUDIO_MANIFEST);
        }
        return fetch('data/audio_manifest.json', { cache: 'no-store' })
            .then(function (r) { return r.json(); })
            .then(function (d) { AUDIO_MANIFEST = d; return d; })
            .catch(function () { return { answers: [], essays: [] }; });
    }

    // 播放速度：题库列表与示例音频共用，设置持久化，正在播放时实时生效
    function setAudioRate(rate) {
        audioRate = rate;
        try { localStorage.setItem(RATE_KEY, String(rate)); } catch (e) {}
        if (demoAudio) { try { demoAudio.playbackRate = rate; } catch (e) {} }
        Array.prototype.forEach.call(document.querySelectorAll('.rate-btn'), function (b) {
            var on = parseFloat(b.getAttribute('data-rate')) === rate;
            b.classList.toggle('active', on);
            b.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        toast('播放速度已设为 ' + rate + 'x');
    }

    function rateBarHtml() {
        var rates = [0.5, 0.75, 1, 1.25, 1.5];
        return '<div class="rate-bar"><span class="rate-label">播放速度</span>' + rates.map(function (r) {
            return '<button class="rate-btn' + (r === audioRate ? ' active' : '') + '" data-rate="' + r +
                '" aria-pressed="' + (r === audioRate ? 'true' : 'false') + '">' + r + 'x</button>';
        }).join('') + '</div>';
    }

    function bindRateBar(root) {
        Array.prototype.forEach.call((root || document).querySelectorAll('.rate-btn'), function (b) {
            if (b.__bound) return;
            b.__bound = true;
            b.addEventListener('click', function (e) {
                e.stopPropagation();
                setAudioRate(parseFloat(b.getAttribute('data-rate')));
            });
        });
    }

    function stopDemoAudio() {
        if (demoAudio) {
            try { demoAudio.pause(); } catch (e) {}
            demoAudio.onplay = demoAudio.onpause = demoAudio.onended = null;
            demoAudio = null;
        }
        audioState.current = null;
        inlineAudioKey = null;
        Array.prototype.forEach.call(document.querySelectorAll('.play-btn'), function (b) {
            b.textContent = '▶'; b.classList.remove('playing');
        });
    }

    // 通用内联播放器：按钮和状态条都通过 key 关联，便于在题库列表、练习页、答案区复用。
    function playInline(key, url, btn, statusEl, label) {
        if (inlineAudioKey === key && demoAudio) {
            stopDemoAudio();
            if (statusEl) statusEl.innerHTML = '';
            return;
        }
        stopDemoAudio();
        if (!url) { toast('暂无这条内容的示范音频'); return; }
        var audio = new Audio(url);
        try { audio.playbackRate = audioRate; } catch (e) {}
        demoAudio = audio;
        inlineAudioKey = key;
        audioState.current = url;
        if (btn) { btn.textContent = '❚❚'; btn.classList.add('playing'); }
        if (statusEl) statusEl.innerHTML = '<span class="audio-loading">▶ 正在播放' + (label ? ' · ' + esc(label) : '') + '</span>';
        audio.onended = function () {
            if (statusEl) statusEl.innerHTML = '';
            if (btn) { btn.textContent = '▶'; btn.classList.remove('playing'); }
        };
        audio.onerror = function () {
            if (statusEl) statusEl.innerHTML = '<span class="audio-loading">音频加载失败</span>';
            if (btn) { btn.textContent = '▶'; btn.classList.remove('playing'); }
        };
        audio.play().catch(function () {
            if (statusEl) statusEl.innerHTML = '<span class="audio-loading">无法播放，请检查网络</span>';
            if (btn) { btn.textContent = '▶'; btn.classList.remove('playing'); }
        });
    }

    function inlineBtn(key, url, label) {
        return '<button class="play-btn small" data-inline-key="' + esc(key) + '" data-inline-url="' + esc(url) + '" data-inline-label="' + esc(label || '') + '" aria-label="播放示范音频">▶</button>';
    }

    function bindInlineButtons(root) {
        Array.prototype.forEach.call((root || document).querySelectorAll('.play-btn[data-inline-key]'), function (btn) {
            if (btn.__bound) return;
            btn.__bound = true;
            btn.addEventListener('click', function (e) {
                e.stopPropagation();
                var key = btn.getAttribute('data-inline-key');
                var url = btn.getAttribute('data-inline-url');
                var label = btn.getAttribute('data-inline-label');
                var status = btn.parentNode.querySelector('.inline-audio-status');
                playInline(key, url, btn, status, label);
            });
        });
        Array.prototype.forEach.call((root || document).querySelectorAll('.hw'), function (el) {
            if (el.__bound) return;
            el.__bound = true;
            el.addEventListener('click', function (e) {
                e.stopPropagation();
                speakWord(el.childNodes[0] ? el.childNodes[0].textContent : el.textContent);
            });
        });
    }

    function audioUrlForItem(item) {
        if (!item) return '';
        if (!AUDIO_MAP) return '';
        if (item.real) {
            var m = loadRealBank(item.type);
            var raw = m[item.index];
            if (item.type === 'reading') return AUDIO_MAP.essayByTitle[raw && raw.title] || '';
            return (AUDIO_MAP.realQuestionById || {})[String(raw && raw.id)] || '';
        }
        if (item.type === 'reading') return AUDIO_MAP.essayByTitle[item.title] || '';
        return (AUDIO_MAP.questionById || {})[String(item.id)] || '';
    }

    function loadRealBank(type) {
        return type === 'reading' ? REAL_ESSAYS : REAL_QUESTIONS;
    }

    function speakWord(word) {
        if (!('speechSynthesis' in window)) { toast('当前浏览器不支持点读发音'); return; }
        try {
            window.speechSynthesis.cancel();
            var u = new SpeechSynthesisUtterance(word);
            u.lang = 'en-US';
            u.rate = 0.8;
            window.speechSynthesis.speak(u);
        } catch (e) { toast('点读发音失败'); }
    }

    function fmtDur(sec) {
        sec = Math.max(0, Math.round(sec || 0));
        return Math.floor(sec / 60) + ':' + (sec % 60 < 10 ? '0' : '') + (sec % 60);
    }

    function renderFeedback() {
        var list = readRecords();
        var readingList = list.filter(function (r) { return r.type === 'reading'; });
        var qaList = list.filter(function (r) { return r.type === 'qa'; });
        var avg = list.length ? Math.round(list.reduce(function (s, r) { return s + (r.elapsed || 0); }, 0) / list.length) : 0;
        var voiced = list.filter(function (r) {
            return r.acoustics && (r.acoustics.activeMs || 0) >= 800 && (r.acoustics.speechRatio || 0) >= 0.05;
        });
        function avgOf(arr, fn) {
            return arr.length ? arr.reduce(function (s, r) { return s + fn(r); }, 0) / arr.length : 0;
        }
        var covList = voiced.filter(function (r) { return r.content && r.type === 'reading'; });
        var html = topbar('练习报告', list.length + ' 次记录', 'home') +
            '<div id="reportWrap">' + reportHtml(buildReport()) + '</div>' +
            '<div class="card feedback-card"><div class="feedback-head"><span class="feedback-title">数据汇总</span>' +
            '<span class="feedback-badge">客观数据</span></div>' +
            '<div class="feedback-row"><span class="k">累计练习</span><span class="v">' + list.length + ' 次</span></div>' +
            '<div class="feedback-row"><span class="k">朗读 / 问答</span><span class="v">' + readingList.length + ' / ' + qaList.length + '</span></div>' +
            '<div class="feedback-row"><span class="k">平均用时</span><span class="v">' + fmt(avg) + '</span></div>' +
            '<div class="feedback-row"><span class="k">有效发声记录</span><span class="v">' + voiced.length + ' 次</span></div>' +
            '<div class="feedback-row"><span class="k">平均发声占比</span><span class="v">' + (voiced.length ? Math.round(avgOf(voiced, function (r) { return r.acoustics.speechRatio; }) * 100) + '%' : '—') + '</span></div>' +
            '<div class="feedback-row"><span class="k">平均长停顿</span><span class="v">' + (voiced.length ? avgOf(voiced, function (r) { return r.acoustics.pauseCount; }).toFixed(1) + ' 次' : '—') + '</span></div>' +
            '<div class="feedback-row"><span class="k">平均词汇覆盖率</span><span class="v">' + (covList.length ? Math.round(avgOf(covList, function (r) { return r.content.coverage; }) * 100) + '%' : '—') + '</span></div>' +
            '</div>';
        if (!list.length) {
            html += '<div class="card state-card"><div class="state-icon">✦</div><div class="state-title">还没有练习记录</div>' +
                '<div class="state-desc">完成一次朗读或问答后，这里会生成反馈与提升建议</div>' +
                '<button class="btn" id="fbStartBtn">去开始练习</button></div>';
        } else {
            html += '<div class="section-label">最近练习</div>' + list.slice(-10).reverse().map(function (r) {
                var title = r.type === 'reading' ? r.title : r.text;
                var brief = r.type === 'reading' ? '用时 ' + fmt(r.elapsed) + ' · ' + (r.words || 0) + ' 词' : '用时 ' + fmt(r.elapsed);
                var acousticBrief = r.acoustics ? '发声 ' + Math.round(r.acoustics.activeMs / 1000) + ' 秒 · 长停顿 ' + r.acoustics.pauseCount + ' 次' : '';
                if (r.content) acousticBrief += (acousticBrief ? ' · ' : '') + '覆盖 ' + Math.round(r.content.coverage * 100) + '% · 疑似漏 ' + r.content.missingCount + ' 词';
                return '<div class="record-item"><div class="record-head"><span class="record-title">' + esc(title) + '</span>' +
                    '<span class="record-time">' + esc(brief) + '</span></div>' +
                    '<div class="record-brief">' + esc(acousticBrief || ('用时 ' + fmt(r.elapsed))) + '</div></div>';
            }).join('') +
                '<button class="btn ghost" id="fbClearBtn">清空记录</button>';
        }
        app.innerHTML = html;
        bindBack('home');
        bindReport(app);
        on('fbStartBtn', 'click', function () { go('home'); });
        on('fbClearBtn', 'click', function () {
            try { localStorage.removeItem(FEEDBACK_KEY); } catch (e) {}
            renderFeedback();
            toast('记录已清空');
        });
    }

    function initPractice(type, params) {
        var isReal = params.get('real') === '1';
        var bank = type === 'reading' ? (isReal ? REAL_ESSAYS : ESSAYS) : (isReal ? REAL_QUESTIONS : QUESTIONS);
        var fixedIndex = -1;
        var raw = params.get('index');
        if (raw !== null && raw !== undefined) {
            var n = parseInt(raw, 10);
            if (!isNaN(n) && n >= 0 && n < bank.length) fixedIndex = n;
        }
        practice = {
            type: type, isReal: isReal, bank: bank, fixedIndex: fixedIndex,
            phase: 'idle', item: null, idx: -1, elapsed: 0, left: 0, preview: false
        };
        if (fixedIndex >= 0) { fillItem(fixedIndex); practice.preview = true; }
    }

    function fillItem(idx) {
        var p = practice;
        p.idx = idx;
        var raw = p.bank[idx];
        if (p.type === 'reading') {
            p.item = {
                no: idx + 1,
                title: raw.title || '',
                words: raw.words || 0,
                source: raw.source || '预赛练习',
                body: (raw.body || '').split('\n\n').filter(function (x) { return x.trim(); }).join('\n\n'),
                retell: raw.retell || '',
                tag: raw.tag || '',
                tip: raw.tip || '',
                cn: raw.cn || '',
                audioUrl: '',
                answerUrl: ''
            };
        } else {
            p.item = {
                no: raw.id || idx + 1,
                text: raw.text || '',
                cat: raw.cat || '',
                cn: raw.cn || '',
                source: raw.source || '预赛练习',
                example: raw.example || '',
                tag: raw.tag || '',
                audioUrl: '',
                answerUrl: ''
            };
        }
    }

    function pickItem() {
        var p = practice;
        var key = (p.isReal ? 'real' : '') + p.type;
        var idx;
        if (p.fixedIndex >= 0) {
            idx = p.fixedIndex;
            p.fixedIndex = -1;
        } else {
            idx = Math.floor(Math.random() * p.bank.length);
            if (p.bank.length > 1 && idx === lastIndex[key]) idx = (idx + 1) % p.bank.length;
        }
        lastIndex[key] = idx;
        fillItem(idx);
    }

    function renderPractice(type, params) {
        if (!practice || practice.type !== type || practice.isReal !== (params.get('real') === '1') || practice.bank !== (type === 'reading' ? (params.get('real') === '1' ? REAL_ESSAYS : ESSAYS) : (params.get('real') === '1' ? REAL_QUESTIONS : QUESTIONS))) {
            initPractice(type, params);
        }
        var p = practice;
        var label = p.fixedIndex >= 0 ? '精练 · ' + (type === 'reading' ? '英文朗读' : '英文问答') :
            (p.isReal ? '真题 · ' + (type === 'reading' ? '英文朗读' : '英文问答') : '模块 ' + (type === 'reading' ? 'A' : 'B') + ' · ' + (type === 'reading' ? '英文朗读' : '英文问答'));
        var progress = p.item ? (p.idx + 1) + ' / ' + p.bank.length : p.bank.length + ' 题';
        var html = topbar(label, progress, p.isReal ? 'real' : 'home') + '<div class="card practice-card" id="practiceCard"></div>';
        app.innerHTML = html;
        // 提前加载题库清单，等练习结束时「示范音频 · 练习后对照」板块可直接用带难词音标的正文。
        loadAudioManifest();
        bindBack(p.isReal ? 'real' : 'home');
        renderPracticeBody();
        if (type === 'qa' && chainToQA) {
            chainToQA = false;
            p.chained = true;
            startPractice();
        }
    }

    function startQAChain() {
        chainToQA = true;
        go('qa');
    }

    function abortChain() {
        chainToQA = false;
        if (practice) practice.chained = false;
        toast('已中止英文问答练习');
        go('home');
    }

    function renderPracticeBody() {
        var p = practice;
        var box = document.getElementById('practiceCard');
        if (!box) return;
        var isReading = p.type === 'reading';
        var totalTime = isReading ? 120 : 90;
        var prepTime = isReading ? 60 : 30;

        if (p.phase === 'idle') {
            var content = '';
            if (p.preview && p.item) {
                content = itemPreviewHtml();
            } else {
                content = '<div class="state-icon">✦</div><div class="state-title">' + (isReading ? '随机抽取短文' : '随机抽取问题') + '</div>' +
                    '<div class="state-desc">点击开始后进入准备倒计时，计时结束后自动录音</div>';
            }
            box.innerHTML = content + '<button class="btn" id="startBtn">' + (p.preview ? '开始精练' : '开始练习') + '</button>';
            on('startBtn', 'click', function () { p.preview = false; startPractice(); });
            return;
        }

        if (p.phase === 'prepare') {
            box.innerHTML = '<div class="timer-box"><div class="timer-label">准备时间 · 请默读' + (isReading ? '短文' : '题目') + '</div>' +
                '<div class="timer" id="timerText">' + fmt(p.left) + '</div></div>' +
                itemPreviewHtml() +
                '<button class="btn ghost" id="startNowBtn">准备好了，提前开始</button>' +
                (p.chained ? '<button class="btn ghost abort-chain" id="abortChainBtn">中止练习（跳过 B 环节）</button>' : '') +
                '<div class="status-text">准备结束后自动开始录音，也可以提前开始' + (p.chained ? '；本环节为朗读后的英文问答，可随时中止' : '') + '</div>';
            on('startNowBtn', 'click', function () { clearInterval(timer); timer = null; enterAnswering(); });
            on('abortChainBtn', 'click', abortChain);
            return;
        }

        if (p.phase === 'answering') {
            box.innerHTML = '<div class="timer-box"><div class="timer-label">' + (isReading ? '朗读限时' : '作答限时') + '</div>' +
                '<div class="timer blue" id="timerText">' + fmt(p.left) + '</div>' +
                '<div class="elapsed"><span class="rec-dot"></span>录音中 · 已用 ' + fmt(p.elapsed) + '</div></div>' +
                '<div class="asr-status checking" id="asrStatus">◌ 正在检查语音转写能力…</div>' +
                itemPreviewHtml() +
                '<button class="btn" id="finishBtn">结束并提交</button>' +
                (p.chained ? '<button class="btn ghost abort-chain" id="abortChainBtn">中止练习（跳过 B 环节）</button>' : '');
            on('finishBtn', 'click', finish);
            on('abortChainBtn', 'click', abortChain);
            return;
        }

        if (p.phase === 'finalizing') {
            box.innerHTML = '<div class="state-icon">◌</div><div class="state-title">正在整理回答文本…</div>' +
                '<div class="state-desc">正在汇总语音转写结果并生成基于文本的评价，请稍候</div>';
            return;
        }

        if (p.phase === 'result') {
            box.innerHTML = '<div class="state-icon ok">✓</div><div class="state-title">练习已完成</div>' +
                '<div class="state-desc">用时 ' + fmt(p.elapsed) + ' · 可回放自己的录音</div>' +
                (recordUrl ? '<div class="record-box"><div>录音回放</div><audio controls src="' + recordUrl + '"></audio></div>' :
                    '<div class="record-box">未能获取录音，计时与练习已正常完成</div>') +
                '<div id="reportWrap">' + reportHtml(buildReport()) + '</div>' +
                practiceDemoHtml() +
                '<div class="card submit-card" id="autoScoreCard">' +
                '<div class="submit-title">本轮评价由系统自动生成</div>' +
                '<div class="submit-desc">评分、维度解析' +
                (p.lastRecord && String(p.lastRecord.transcript || '').trim()
                    ? (p.type === 'reading' ? '、漏读标注与语法批改' : '、回答文本转写、结构检测与语法检查')
                    : '、表达结构检测') +
                '与提升建议已按录音客观信号' +
                (p.lastRecord && String(p.lastRecord.transcript || '').trim() ? '及语音转写文本' : '') +
                '自动完成，无需提交、无需等待老师批改；内容正确性与发音标准度请回听上方录音复核。</div>' +
                '<div class="submit-state ok">✓ 已完成自动评分，可复制反馈、查看报告或继续练习</div>' +
                '</div>' +
                '<div class="btn-row">' +
                '<button class="btn ghost" id="copyFbBtn">复制反馈文字</button>' +
                '<button class="btn ghost" id="nextBtn">再来一题</button>' +
                '</div>' +
                (p.type === 'reading' && !p.isReal ? '<button class="btn primary" id="chainQaBtn">继续 · 英文问答（B）</button>' : '') +
                '<button class="btn ghost" id="fbBtn">查看全部反馈记录</button>' +
                '<button class="btn ghost" id="homeBtn">返回首页</button>';
            bindReport(box);
            bindDemoToggles(box);
            bindRateBar(box);
            // 清单是异步加载的：若还没到位，先用 audio_map.js 渲染一版，加载完成后补上带难词音标的正文。
            if (!AUDIO_MANIFEST) {
                loadAudioManifest().then(function (d) {
                    if (!AUDIO_MANIFEST) AUDIO_MANIFEST = d;
                    if (practice === p && p.phase === 'result') renderPracticeBody();
                });
            }
            on('copyFbBtn', 'click', function () { if (p.lastRecord) copyFeedback(p.lastRecord); });
            on('nextBtn', 'click', function () { startPractice(); });
            on('chainQaBtn', 'click', function () { startQAChain(); });
            on('fbBtn', 'click', function () { go('feedback'); });
            on('homeBtn', 'click', function () { go('home'); });
        }
    }

    // 练习结束后的「示范音频 · 练习后对照」板块：
    // A 朗读 = 整篇示范朗读 + 可展开的短文原文（带难词音标）；
    // B 问答 = 题目示范朗读 + 英文参考答案（可展开、带难词音标）+ 参考答案示范音频。
    // 音频优先取 audio_manifest.json 对应条目，未加载时用 audio_map.js 兜底；无数据就如实说明，不编造。
    function normText(s) {
        return String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
    }

    function manifestFind(group, fn) {
        if (!AUDIO_MANIFEST || !AUDIO_MANIFEST[group]) return null;
        var arr = AUDIO_MANIFEST[group];
        for (var i = 0; i < arr.length; i++) { if (fn(arr[i])) return arr[i]; }
        return null;
    }

    function demoAudioRow(label, url, key, hint) {
        var row = '<div class="demo-row"><div class="demo-label">' + esc(label) + '</div>';
        if (!url) return row + '<div class="demo-note">这条暂无示范音频</div></div>';
        return row + '<div class="inline-audio-row">' + inlineBtn(key, url, label) +
            '<span class="inline-audio-status"></span><span class="inline-audio-label">' + esc(hint || '') + '</span></div></div>';
    }

    function demoSection(id, label, body) {
        return '<button class="demo-toggle" data-demo-toggle="' + id + '">' + esc(label) + '<span>展开 ▾</span></button>' +
            '<div class="demo-body" id="' + id + '" hidden>' + body + '</div>';
    }

    function bindDemoToggles(root) {
        Array.prototype.forEach.call((root || document).querySelectorAll('[data-demo-toggle]'), function (b) {
            if (b.__bound) return;
            b.__bound = true;
            b.addEventListener('click', function () {
                var body = document.getElementById(b.getAttribute('data-demo-toggle'));
                if (!body) return;
                var opening = body.hasAttribute('hidden');
                if (opening) body.removeAttribute('hidden'); else body.setAttribute('hidden', '');
                b.classList.toggle('open', opening);
                var s = b.querySelector('span');
                if (s) s.textContent = opening ? '收起 ▴' : '展开 ▾';
            });
        });
    }

    function practiceDemoHtml() {
        var p = practice;
        if (!p || !p.item) return '';
        var item = p.item;
        var isReading = p.type === 'reading';
        var rows = [], sections = [];

        if (isReading) {
            var ess = manifestFind('essays', function (e) { return e.title === item.title; });
            var essayUrl = (ess && ess.audio) ||
                ((AUDIO_MAP && AUDIO_MAP.essayByTitle) ? (AUDIO_MAP.essayByTitle[item.title] || '') : '');
            rows.push(demoAudioRow('整篇示范朗读', essayUrl, 'demo-essay-' + item.no, '对照停顿、连读与语调'));
            sections.push(demoSection('demo-essay-text', '查看短文原文（带难词音标）',
                '<div class="audio-text">' + ((ess && ess.html) || esc(item.body || '')) + '</div>'));
            if (item.retell) {
                sections.push(demoSection('demo-retell', '查看 80 秒复述参考答案',
                    '<div class="audio-text">' + esc(item.retell) + '</div>'));
            }
        } else {
            var q = manifestFind('questions', function (x) {
                return normText(x.text) === normText(item.text) || normText(x.title) === normText(item.text);
            });
            var qUrl = (q && q.audio) || (AUDIO_MAP ? (
                (p.isReal ? (AUDIO_MAP.realQuestionById || {}) : (AUDIO_MAP.questionById || {}))[String(item.no)] || ''
            ) : '');
            rows.push(demoAudioRow('题目示范朗读', qUrl, 'demo-question-' + item.no, '再听一遍题目，核对自己的理解'));

            var example = item.example || '';
            var ans = example ? manifestFind('answers', function (a) { return normText(a.text) === normText(example); }) : null;
            var ansUrl = (ans && ans.audio) ||
                ((AUDIO_MAP && AUDIO_MAP.answerById) ? (AUDIO_MAP.answerById[String(item.no)] || '') : '');
            if (example) {
                rows.push(demoAudioRow('参考答案示范', ansUrl, 'demo-answer-' + item.no, '听示范答案的表达与节奏'));
                sections.push(demoSection('demo-answer', '查看英文参考答案（带难词音标）',
                    '<div class="audio-text">' + ((ans && ans.html) || esc(example)) + '</div>'));
            } else {
                sections.push('<div class="demo-note">本题为开放问答，题库暂未收录配套英文参考答案；可先听题目示范音频，再回听自己的录音，按「表态—理由—细节—收尾」自查。</div>');
            }
        }

        return '<div class="card demo-card" id="practiceDemoCard">' +
            '<div class="demo-head"><span class="demo-title">示范音频 · 练习后对照</span>' +
            '<span class="badge">' + (isReading ? 'A · 英文朗读' : 'B · 英文问答') + '</span></div>' +
            '<div class="demo-note">' + (isReading
                ? '先听整篇示范，再展开原文跟读；带音标的彩色单词可点击听读音。'
                : '听完题目示范后，可查看参考答案并播放答案示范；带音标的彩色单词可点击听读音。') + '</div>' +
            rateBarHtml() + rows.join('') + sections.join('') + '</div>';
    }

    function itemPreviewHtml() {
        var p = practice;
        if (!p.item) return '';
        var url = p.item.audioUrl || '';
        if (p.type === 'reading') {
            var play = url ? '<span class="essay-audio">' + inlineBtn('preview-' + p.item.no + '-' + p.item.title, url, '示范朗读') +
                '<span class="inline-audio-status"></span></span>' : '';
            return '<div class="essay-title-row">' + play + '<span class="essay-title">' + esc(p.item.title) + '</span></div>' +
                '<div class="essay-meta"><span class="badge">' + esc(p.item.source) + '</span>' +
                (p.item.tag ? ' <span class="badge v' + esc(p.item.tag) + '">' + esc(p.item.tag) + ' 更新</span>' : '') +
                ' · ' + p.item.words + ' words · 第 ' + p.item.no + ' 篇</div>' +
                (p.item.tip ? '<div class="essay-tip">' + esc(p.item.tip) + '</div>' : '') +
                '<div class="essay-body">' + esc(p.item.body) + '</div>';
        }
        return '<div class="question-text">' + esc(p.item.no) + '. ' + esc(p.item.text) + '</div>' +
            '<div class="essay-meta"><span class="badge">' + esc(p.item.source) + '</span>' +
            (p.item.tag ? ' <span class="badge v' + esc(p.item.tag) + '">' + esc(p.item.tag) + ' 更新</span>' : '') +
            (p.item.cat ? ' · ' + esc(p.item.cat) : '') + '</div>' +
            (p.item.cn ? '<div class="cn-text">' + esc(p.item.cn) + '</div>' : '');
    }

    function startPractice() {
        var p = practice;
        pickItem();
        p.phase = 'prepare';
        p.elapsed = 0;
        p.left = p.type === 'reading' ? 60 : 30;
        recordUrl = '';
        recordBlob = null;
        levels = [];
        recognizedText = '';
        renderPracticeBody();
        clearInterval(timer);
        timer = setInterval(function () {
            p.left -= 1;
            var el = document.getElementById('timerText');
            if (el) el.textContent = fmt(p.left);
            if (p.left <= 0) { clearInterval(timer); timer = null; enterAnswering(); }
        }, 1000);
        toast('准备开始，请默读' + (p.type === 'reading' ? '短文' : '题目'));
    }

    function enterAnswering() {
        var p = practice;
        p.phase = 'answering';
        p.left = p.type === 'reading' ? 120 : 90;
        p.elapsed = 0;
        renderPracticeBody();
        startRecording();
        clearInterval(timer);
        timer = setInterval(function () {
            p.left -= 1;
            p.elapsed += 1;
            var t = document.getElementById('timerText');
            if (t) t.textContent = fmt(p.left);
            var e = document.querySelector('.elapsed');
            if (e) e.innerHTML = '<span class="rec-dot"></span>录音中 · 已用 ' + fmt(p.elapsed);
            if (p.left <= 0) { clearInterval(timer); timer = null; finish(); }
        }, 1000);
        toast('计时开始，请开始' + (p.type === 'reading' ? '朗读' : '作答'));
    }

    function startLevelSampling(s) {
        try {
            var AC = window.AudioContext || window.webkitAudioContext;
            if (!AC) return;
            audioContext = new AC();
            var src = audioContext.createMediaStreamSource(s);
            analyser = audioContext.createAnalyser();
            analyser.fftSize = 1024;
            var gain = audioContext.createGain();
            gain.gain.value = 0;
            src.connect(analyser);
            analyser.connect(gain);
            gain.connect(audioContext.destination);
            levels = [];
            var buf = new Uint8Array(analyser.fftSize);
            levelTimer = setInterval(function () {
                analyser.getByteTimeDomainData(buf);
                var sum = 0;
                for (var i = 0; i < buf.length; i++) {
                    var v = (buf[i] - 128) / 128;
                    sum += v * v;
                }
                levels.push(Math.sqrt(sum / buf.length));
            }, 100);
        } catch (e) {
            levels = [];
        }
    }

    function analyzeLevels() {
        if (!levels || levels.length < 5) return null;
        var threshold = 0.02;
        var n = levels.length;
        var active = 0, sum = 0, sq = 0, run = 0;
        var pauses = [];
        for (var i = 0; i < n; i++) {
            var v = levels[i];
            sum += v; sq += v * v;
            if (v > threshold) {
                active++;
                if (run > 0) { pauses.push(run * 100); run = 0; }
            } else {
                run++;
            }
        }
        if (run > 0) pauses.push(run * 100);
        if (active === 0) return null;
        var meaningful = 0, longest = 0;
        for (var j = 0; j < pauses.length; j++) {
            if (pauses[j] >= 400) meaningful++;
            if (pauses[j] > longest) longest = pauses[j];
        }
        var avg = sum / n;
        var std = Math.sqrt(Math.max(0, sq / n - avg * avg));
        return {
            totalMs: n * 100,
            activeMs: active * 100,
            speechRatio: Math.round((active / n) * 1000) / 1000,
            pauseCount: meaningful,
            longestPauseMs: longest,
            avgRms: Math.round(avg * 1000) / 1000,
            rmsStd: Math.round(std * 1000) / 1000
        };
    }

    function normalizeWords(text) {
        return String(text || '').toLowerCase().replace(/['’`]/g, ' ').replace(/[^a-z0-9\s]/g, ' ')
            .replace(/\s+/g, ' ').trim().split(' ').filter(function (w) { return w.length > 0; });
    }

    function splitSentences(text) {
        var parts = String(text || '').replace(/\s+/g, ' ').trim().match(/[^.!?]+[.!?]?/g) || [];
        return parts.map(function (s) { return s.trim(); }).filter(function (s) { return s.length > 0; });
    }

    function lcsCovered(a, b) {
        var n = a.length, m = b.length, covered = [];
        if (!n || !m) return covered;
        var dp = [];
        for (var i = 0; i <= n; i++) dp.push(new Uint16Array(m + 1));
        for (var x = n - 1; x >= 0; x--) {
            for (var y = m - 1; y >= 0; y--) {
                dp[x][y] = a[x] === b[y] ? dp[x + 1][y + 1] + 1 : Math.max(dp[x + 1][y], dp[x][y + 1]);
            }
        }
        var p = 0, q = 0;
        while (p < n && q < m) {
            if (a[p] === b[q]) { covered.push(p); p++; q++; }
            else if (dp[p + 1][q] >= dp[p][q + 1]) p++;
            else q++;
        }
        return covered;
    }

    function compareReading(original, heard) {
        var ow = normalizeWords(original), hw = normalizeWords(heard);
        if (!ow.length || !hw.length) return null;
        var covered = lcsCovered(ow, hw);
        var inCover = {};
        covered.forEach(function (i) { inCover[i] = true; });
        var missing = [];
        for (var i = 0; i < ow.length; i++) if (!inCover[i]) missing.push(ow[i]);
        var seen = {}, sample = [];
        missing.forEach(function (w) {
            if (!seen[w]) { seen[w] = true; if (sample.length < 12) sample.push(w); }
        });
        var skipped = [];
        splitSentences(original).forEach(function (s) {
            var sw = normalizeWords(s);
            if (sw.length < 3) return;
            var hit = 0;
            sw.forEach(function (w) { if (hw.indexOf(w) >= 0) hit++; });
            if (hit / sw.length < 0.45) skipped.push(s);
        });
        return {
            totalWords: ow.length,
            matchedWords: covered.length,
            coverage: Math.round(covered.length / ow.length * 1000) / 1000,
            heardWords: hw.length,
            missingCount: missing.length,
            sampleMissing: sample,
            likelySkipped: skipped.slice(0, 4)
        };
    }

    // 定稿文本 = 已确认结果 + 最后一段尚未确认的结果（去重，避免重复拼接）。
    function currentTranscript() {
        var fin = recognizedText.trim();
        var itm = recognizedInterim.trim();
        if (itm && fin.indexOf(itm) < 0) fin = (fin + ' ' + itm).trim();
        return fin.replace(/\s+/g, ' ').trim();
    }

    function updateAsrStatus() {
        var el = document.getElementById('asrStatus');
        if (!el) return;
        var msg, cls;
        if (!speechSupported || speechError === 'unsupported') {
            cls = 'off'; msg = '○ 当前浏览器不支持语音转写 · 将按录音客观信号评价';
        } else if (speechError === 'network') {
            cls = 'off'; msg = '○ 语音识别服务连接失败 · 将按录音客观信号评价';
        } else if (speechError === 'denied') {
            cls = 'off'; msg = '○ 语音识别权限被拒绝 · 将按录音客观信号评价';
        } else if (speechError === 'mic' || speechError === 'capture') {
            cls = 'off'; msg = '○ 麦克风不可用 · 将按录音客观信号评价';
        } else {
            cls = 'on'; msg = '● 语音转写进行中 · 结束后按回答文本评价';
        }
        el.className = 'asr-status ' + cls;
        el.textContent = msg;
    }

    function startSpeechRecognition() {
        var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
        speechError = '';
        if (!SR) { speechSupported = false; speechError = 'unsupported'; updateAsrStatus(); return; }
        speechSupported = true;
        try {
            recognition = new SR();
            recognition.lang = 'en-US';
            recognition.continuous = true;
            recognition.interimResults = true;
            recognition.onresult = function (e) {
                var interim = '';
                for (var i = e.resultIndex; i < e.results.length; i++) {
                    var res = e.results[i];
                    var txt = (res[0] && res[0].transcript) || '';
                    if (res.isFinal) recognizedText += txt + ' ';
                    else interim += txt + ' ';
                }
                // 最后一句常停在 interim，保留它，结束时并入定稿文本。
                recognizedInterim = interim.trim();
            };
            recognition.onerror = function (e) {
                var err = e && e.error;
                if (err === 'not-allowed' || err === 'service-not-allowed') speechError = 'denied';
                else if (err === 'network') speechError = 'network';
                else if (err === 'audio-capture') speechError = 'capture';
                updateAsrStatus();
            };
            recognition.onend = function () {
                // Chrome 在静音或长时间识别后会自行结束；只要仍在作答就重新拉起，避免转写只覆盖前半段。
                if (speechOn && practice && practice.phase === 'answering') {
                    setTimeout(function () {
                        if (speechOn && recognition && practice && practice.phase === 'answering') {
                            try { recognition.start(); } catch (e) {}
                        }
                    }, 150);
                }
            };
            recognition.start();
            speechOn = true;
            updateAsrStatus();
        } catch (e) {
            speechSupported = false;
            speechError = 'unsupported';
            recognition = null;
            speechOn = false;
            updateAsrStatus();
        }
    }

    function stopSpeechRecognition() {
        speechOn = false;
        if (recognition) {
            try { recognition.stop(); } catch (e) {}
            recognition = null;
        }
    }

    // 录音设备选择：系统默认设备经常被设成「立体声混音」这类回环设备（录的是电脑播放声，
    // 说话不会有输入）。这里优先绑定真正的麦克风，避免"指针不动／录不到音"。
    var MIC_KEY = 'fltrp_mic_device_v1';
    var MIC_BAD = /立体声混音|stereo\s*mix|what\s*u\s*hear|loopback|回环|线路输入|line\s*in|wave\s*out|cable\s*output|虚拟/i;
    var MIC_GOOD = /麦克风|microphone|\bmic\b|array|阵列/i;

    function isLoopback(label) { return MIC_BAD.test(String(label || '')); }

    function getMicStream() {
        var saved = null;
        try { saved = localStorage.getItem(MIC_KEY); } catch (e) {}
        var first = saved
            ? navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: saved } } })
            : Promise.reject(new Error('no saved device'));
        return first.catch(function () {
            return navigator.mediaDevices.getUserMedia({ audio: true }).then(function (s) {
                var t = s.getAudioTracks()[0];
                var label = String((t && t.label) || '');
                if (!isLoopback(label)) return s;
                // 默认设备是回环/虚拟设备，找一个真正的麦克风替换
                return navigator.mediaDevices.enumerateDevices().then(function (list) {
                    var cands = (list || []).filter(function (d) {
                        return d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default' &&
                            !isLoopback(d.label) && MIC_GOOD.test(String(d.label || ''));
                    });
                    if (!cands.length) {
                        toast('当前默认录音设备是「' + label + '」，可能收不到说话声，请到系统声音设置里改选麦克风');
                        return s;
                    }
                    return navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: cands[0].deviceId } } })
                        .then(function (s2) {
                            s.getTracks().forEach(function (x) { x.stop(); });
                            try { localStorage.setItem(MIC_KEY, cands[0].deviceId); } catch (e) {}
                            return s2;
                        })
                        .catch(function () { return s; });
                }).catch(function () { return s; });
            });
        });
    }

    function startRecording() {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder) {
            toast('当前环境不支持录音，计时仍会正常进行');
            return;
        }
        getMicStream().then(function (s) {
            stream = s;
            var _t = s.getAudioTracks()[0];
            if (_t && window.console) console.info('[录音设备] 正在使用：' + (_t.label || '未知设备'));
            chunks = [];
            recognizedText = '';
            recognizedInterim = '';
            startLevelSampling(s);
            // 录音开始 1.6 秒后做一次电平体检：麦克风音量过低时明确提示，
            // 否则用户会看到"录了但没有声音"却查不出原因。
            setTimeout(function () {
                if (stream !== s || !levels || !levels.length) return;
                var mx = 0;
                for (var i = 0; i < levels.length; i++) { if (levels[i] > mx) mx = levels[i]; }
                if (mx < 0.018) toast('麦克风音量过低：请到系统「声音设置 → 输入 → 级别」把音量调到 100');
            }, 1600);
            // 朗读与问答都尝试语音转写；不支持的浏览器会自动回落到声学信号评价。
            startSpeechRecognition();
            try {
                recorder = new MediaRecorder(s);
                recorder.ondataavailable = function (e) { if (e.data && e.data.size) chunks.push(e.data); };
                recorder.onstop = function () {
                    if (chunks.length) {
                        var blob = new Blob(chunks, { type: chunks[0].type || 'audio/webm' });
                        recordBlob = blob;
                        recordUrl = URL.createObjectURL(blob);
                    }
                    if (stream) { stream.getTracks().forEach(function (t) { t.stop(); }); stream = null; }
                    // onstop 是异步的，结果页可能已在录音 blob 生成前渲染完毕。
                    // 此时重绘一次，确保录音回放在 iOS/平板等编码较慢的设备上正常出现。
                    if (practice && practice.phase === 'result') {
                        try { renderPracticeBody(); } catch (e) {}
                    }
                };
                recorder.start();
            } catch (e) {
                toast('无法启动录音，计时仍会正常进行');
            }
        }).catch(function () {
            speechSupported = false;
            speechError = 'mic';
            updateAsrStatus();
            toast('未获得麦克风权限，计时仍会正常进行');
        });
    }

    function finish() {
        clearInterval(timer); timer = null;
        if (levelTimer) { clearInterval(levelTimer); levelTimer = null; }
        var acoustics = analyzeLevels();
        var p = practice;
        if (audioContext) { try { audioContext.close(); } catch (e) {} audioContext = null; }
        analyser = null;
        var hadRecorder = !!recorder;
        if (recorder && recorder.state !== 'inactive') { try { recorder.stop(); } catch (e) {} }
        // Chrome 会把最后一段识别结果在 stop() 之后异步送回。若同步定稿，结尾一句会丢失。
        // 因此先进入收尾态，留一个短窗口再落记录；不支持识别的浏览器立即定稿，行为不变。
        stopSpeechRecognition();
        p.phase = 'finalizing';
        renderPracticeBody();
        var waitMs = (speechSupported && !speechError && currentTranscript()) ? 600 : 0;
        setTimeout(function () {
            if (practice !== p || p.phase !== 'finalizing') return;
            finalizeResult(p, acoustics, hadRecorder);
        }, waitMs);
    }

    function finalizeResult(p, acoustics, hadRecorder) {
        var text = currentTranscript();
        var content = null;
        if (p.type === 'reading' && p.item && p.item.body && text) {
            content = compareReading(p.item.body, text);
        }
        p.phase = 'result';
        p.lastRecord = saveRecord({
            type: p.type,
            real: p.isReal,
            title: p.type === 'reading' ? p.item.title : p.item.text,
            text: p.type === 'qa' ? p.item.text : '',
            words: p.type === 'reading' ? (p.item.words || 0) : 0,
            cat: p.type === 'qa' ? (p.item.cat || '') : '',
            cn: p.type === 'qa' ? (p.item.cn || '') : '',
            source: p.item.source || '',
            transcript: text,
            elapsed: p.elapsed || 0,
            hasRecording: !!recordUrl,
            acoustics: acoustics,
            content: content
        });
        renderPracticeBody();
        if (hadRecorder) {
            setTimeout(function () {
                if (practice === p && p.phase === 'result') renderPracticeBody();
            }, 300);
        }
    }

    // 任何视图重绘后自动绑定内联音频按钮与难词点读。
    try {
        var observer = new MutationObserver(function () { bindInlineButtons(app); });
        observer.observe(app, { childList: true, subtree: true });
    } catch (e) {}

    window.addEventListener('hashchange', render);
    if (!location.hash) location.hash = '#/gate';
    else render();
})();
