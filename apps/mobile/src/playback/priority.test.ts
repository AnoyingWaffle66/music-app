import { Lane, whileUrgent } from "./priority";

/** A task the test finishes by hand. */
function task(log: string[], name: string) {
    let finish!: () => void;
    let fail!: (e: Error) => void;
    const run = jest.fn(
        () =>
            new Promise<string>((resolve, reject) => {
                log.push(`start ${name}`);
                finish = () => resolve(name);
                fail = reject;
            }),
    );
    return { run, finish: () => finish(), fail: (e: Error) => fail(e) };
}

const flush = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe("Lane", () => {
    it("runs `parallel` tasks at once, in order", async () => {
        const log: string[] = [];
        const lane = new Lane(2);
        const [a, b, c] = ["a", "b", "c"].map(n => task(log, n));
        const done = [lane.run("a", a.run), lane.run("b", b.run), lane.run("c", c.run)];
        expect(log).toEqual(["start a", "start b"]);
        a.finish();
        await flush();
        expect(log).toEqual(["start a", "start b", "start c"]);
        b.finish();
        c.fail(new Error("no"));
        await expect(done[0]).resolves.toBe("a");
        await expect(done[2]).rejects.toThrow("no");
    });

    it("runs the newest first when asked to", async () => {
        const log: string[] = [];
        const lane = new Lane(1, true);
        const [a, b, c] = ["a", "b", "c"].map(n => task(log, n));
        void lane.run("a", a.run);
        void lane.run("b", b.run);
        void lane.run("c", c.run);
        a.finish();
        await flush();
        expect(log).toEqual(["start a", "start c"]);
    });

    it("holds back while a song is urgent, except work for that song", async () => {
        const log: string[] = [];
        const lane = new Lane(1);
        const urgent = task(log, "urgent");
        const [x, y] = ["x", "y"].map(n => task(log, n));
        const waited = whileUrgent("y", urgent.run);
        void lane.run("x", x.run);
        void lane.run("y", y.run);
        // "x" waits; "y" is the urgent song's own work, so it starts.
        expect(log).toEqual(["start urgent", "start y"]);
        urgent.finish();
        await expect(waited).resolves.toBe("urgent");
        await flush();
        y.finish();
        await flush();
        expect(log).toContain("start x");
    });

    it("counts a song asked for twice until both are done", async () => {
        const log: string[] = [];
        const lane = new Lane(1);
        const first = task(log, "u1");
        const second = task(log, "u2");
        const one = whileUrgent("s", first.run);
        const two = whileUrgent("s", second.run);
        const x = task(log, "x");
        void lane.run("x", x.run);
        first.finish();
        await one;
        await flush();
        expect(log).not.toContain("start x");
        second.fail(new Error("gone"));
        await expect(two).rejects.toThrow("gone");
        await flush();
        expect(log).toContain("start x");
    });
});
