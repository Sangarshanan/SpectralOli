// Places loops on a 2D map by how they sound, from the CLAP embeddings Freesound returns.

export const MAP_W = 1000;
export const MAP_H = 560;
const MARGIN = 25;
const LOOKALIKE = 0.85; // similarity above which two loops by one user share a dot

const similarity = (a, b) => a.sim_laion_clap.reduce((sum, v, k) => sum + v * b.sim_laion_clap[k], 0);

// t-SNE (van der Maaten & Hinton, 2008): puts vectors that are close to each other close in 2D.
function project(vectors, { perplexity = 30, rate = 20, steps = 500 } = {}) {
    const n = vectors.length, target = Math.log(Math.max(2, Math.min(perplexity, (n - 1) / 3)));
    const dist = new Float64Array(n * n), near = new Float64Array(n * n), close = new Float64Array(n * n);
    for (let i = 0; i < n; i++) for (let j = 0; j < i; j++) {
        dist[i * n + j] = dist[j * n + i] = vectors[i].reduce((sum, v, k) => sum + (v - vectors[j][k]) ** 2, 0);
    }
    // How near every other point is to point i; `beta` is searched so each point has about as many neighbours.
    for (let i = 0; i < n; i++) {
        for (let beta = 1, low = 0, high = Infinity, step = 0; step < 50; step++) {
            let total = 0, weighted = 0;
            for (let j = 0; j < n; j++) {
                const p = near[i * n + j] = i === j ? 0 : Math.exp(-dist[i * n + j] * beta);
                total += p;
                weighted += p * dist[i * n + j];
            }
            for (let j = 0; j < n; j++) near[i * n + j] /= total;
            const excess = Math.log(total) + beta * weighted / total - target;
            if (Math.abs(excess) < 1e-4) break;
            if (excess > 0) low = beta; else high = beta;
            beta = high === Infinity ? beta * 2 : (low + high) / 2;
        }
    }

    let seed = 1; // fixed, so the same results always give the same map
    const random = () => (seed = seed * 16807 % 2147483647) / 2147483647 - 0.5;
    const at = Float64Array.from({ length: 2 * n }, () => random() * 1e-3);
    const speed = new Float64Array(2 * n), gain = new Float64Array(2 * n).fill(1), slope = new Float64Array(2 * n);
    for (let step = 0; step < steps; step++) {
        const early = step < 100; // clusters form first, pulled together harder
        let total = 0;
        for (let i = 0; i < n; i++) for (let j = 0; j < i; j++) {
            total += 2 * (close[i * n + j] = 1 / (1 + (at[2 * i] - at[2 * j]) ** 2 + (at[2 * i + 1] - at[2 * j + 1]) ** 2));
        }
        slope.fill(0);
        for (let i = 0; i < n; i++) for (let j = 0; j < i; j++) {
            const wanted = (near[i * n + j] + near[j * n + i]) / (2 * n), q = close[i * n + j];
            const force = 4 * ((early ? 12 : 1) * wanted - q / total) * q;
            for (const axis of [0, 1]) {
                const pull = force * (at[2 * i + axis] - at[2 * j + axis]);
                slope[2 * i + axis] += pull;
                slope[2 * j + axis] -= pull;
            }
        }
        for (let k = 0; k < 2 * n; k++) {
            gain[k] = Math.max(0.01, slope[k] > 0 === speed[k] > 0 ? gain[k] * 0.8 : gain[k] + 0.2);
            speed[k] = (early ? 0.5 : 0.8) * speed[k] - rate * gain[k] * slope[k];
            at[k] += speed[k];
        }
    }
    return Array.from({ length: n }, (_, i) => [at[2 * i], at[2 * i + 1]]);
}

// Turns search results into dots { items, count, x, y, r }. The first item is the one to play.
export function layoutLoops(results, fold = true) {
    const dots = [];
    for (const item of results) {
        const twin = fold && dots.find(({ items: [first] }) => first.username === item.username && similarity(first, item) > LOOKALIKE);
        if (twin) twin.items.push(item);
        else dots.push({ items: [item] });
    }

    const points = dots.length > 1 ? project(dots.map(dot => dot.items[0].sim_laion_clap)) : [[0, 0]];
    const ranges = [0, 1].map(axis => { // a few outliers must not squeeze the rest together
        const sorted = points.map(p => p[axis]).sort((a, b) => a - b), edge = Math.floor(sorted.length * 0.02);
        return [sorted[edge], sorted.at(-1 - edge)];
    });
    const clamp = (v, max) => Math.min(max - MARGIN, Math.max(MARGIN, v));
    const place = (i, axis, max) => {
        const [low, high] = ranges[axis];
        return high > low ? clamp(MARGIN + (points[i][axis] - low) / (high - low) * (max - 2 * MARGIN), max) : max / 2;
    };
    dots.forEach((dot, i) => {
        dot.count = dot.items.reduce((sum, item) => sum + (item.n_from_same_pack ?? 1), 0);
        dot.r = Math.min(18, 7 + 2.2 * Math.sqrt(dot.count - 1));
        dot.x = place(i, 0, MAP_W);
        dot.y = place(i, 1, MAP_H);
    });

    // Nudge overlapping dots apart so each can be clicked.
    for (let round = 0; round < 120; round++) for (const a of dots) for (const b of dots) {
        if (a === b) break;
        const dx = a.x - b.x || 0.01, dy = a.y - b.y || 0.01, gap = Math.hypot(dx, dy), push = (a.r + b.r + 2 - gap) / gap / 4;
        if (push <= 0) continue;
        a.x = clamp(a.x + dx * push, MAP_W);
        a.y = clamp(a.y + dy * push, MAP_H);
        b.x = clamp(b.x - dx * push, MAP_W);
        b.y = clamp(b.y - dy * push, MAP_H);
    }
    return dots;
}
