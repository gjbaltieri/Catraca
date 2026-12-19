import path from 'node:path';

const useColor = !process.env.NO_COLOR;

const c = {
    reset: useColor ? '\x1b[0m' : '',
    bold: useColor ? '\x1b[1m' : '',
    dim: useColor ? '\x1b[2m' : '',
    red: useColor ? '\x1b[31m' : '',
    green: useColor ? '\x1b[32m' : '',
    yellow: useColor ? '\x1b[33m' : '',
    cyan: useColor ? '\x1b[36m' : '',
    bgRed: useColor ? '\x1b[41m' : '',
    bgGreen: useColor ? '\x1b[42m' : '',
    white: useColor ? '\x1b[37m' : '',
};

const formatMs = (ms) => {
    if (typeof ms !== 'number' || Number.isNaN(ms)) return '';
    return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${ms.toFixed(1)}ms`;
};

const relFile = (file) => (file ? path.relative(process.cwd(), file) : '');

export default async function* compactReporter(source) {
    const startedAt = performance.now();
    let passed = 0;
    let failed = 0;
    let skipped = 0;
    let todo = 0;
    let suites = 0;
    const failures = [];
    const suiteCounts = new Map();

    for await (const event of source) {
        const { type, data } = event;

        if (type === 'test:pass') {
            const isSuite = data.details?.type === 'suite';
            if (isSuite) {
                suites++;
                if (data.nesting === 0) {
                    const count = suiteCounts.get(data.file) ?? 0;
                    const duration = formatMs(data.details?.duration_ms);
                    const fileLabel = relFile(data.file);
                    yield `${c.green}✔${c.reset} ${c.bold}${data.name}${c.reset} ${c.dim}(${count} ${count === 1 ? 'teste' : 'testes'}, ${duration})${fileLabel ? ` — ${fileLabel}` : ''}${c.reset}\n`;
                    suiteCounts.delete(data.file);
                }
            } else if (data.skip) {
                skipped++;
            } else if (data.todo) {
                todo++;
            } else {
                passed++;
                suiteCounts.set(data.file, (suiteCounts.get(data.file) ?? 0) + 1);
            }
        } else if (type === 'test:fail') {
            const isSuite = data.details?.type === 'suite';
            if (isSuite) {
                suites++;
                if (data.nesting === 0) {
                    const duration = formatMs(data.details?.duration_ms);
                    const fileLabel = relFile(data.file);
                    yield `${c.red}✖${c.reset} ${c.bold}${c.red}${data.name}${c.reset} ${c.dim}(${duration})${fileLabel ? ` — ${fileLabel}` : ''}${c.reset}\n`;
                    suiteCounts.delete(data.file);
                }
            } else {
                failed++;
                const err = data.details?.error;
                failures.push({
                    name: data.name,
                    file: relFile(data.file),
                    message: err?.cause?.message ?? err?.message ?? String(err ?? 'Erro desconhecido'),
                });
            }
        }
    }

    if (failures.length > 0) {
        yield `\n${c.bold}${c.red}Falhas (${failures.length}):${c.reset}\n`;
        for (const failure of failures) {
            yield `  ${c.red}✖ ${failure.name}${c.reset}${failure.file ? ` ${c.dim}(${failure.file})${c.reset}` : ''}\n`;
            yield `    ${c.dim}${failure.message}${c.reset}\n`;
        }
    }

    const total = passed + failed + skipped + todo;
    const elapsed = formatMs(performance.now() - startedAt);
    const badge = failed > 0
        ? `${c.bgRed}${c.white}${c.bold} FAIL ${c.reset}`
        : `${c.bgGreen}${c.white}${c.bold} PASS ${c.reset}`;
    const parts = [
        `${c.green}${c.bold}${passed} ok${c.reset}`,
        failed > 0 ? `${c.red}${c.bold}${failed} falhas${c.reset}` : null,
        skipped > 0 ? `${c.yellow}${skipped} pulados${c.reset}` : null,
        todo > 0 ? `${c.cyan}${todo} todo${c.reset}` : null,
    ].filter(Boolean);

    yield `\n${badge} ${parts.join(` ${c.dim}|${c.reset} `)} ${c.dim}(${total} testes em ${suites} suítes • ${elapsed})${c.reset}\n`;
}
