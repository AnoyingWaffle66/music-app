import { screen } from "@testing-library/react-native";

/**
 * Host elements whose props match `match` (RNTL 14 dropped the `UNSAFE_*ByProps`
 * queries). A value of `Function` matches any function, `undefined` any value present.
 */
export function allByProps(match: Record<string, unknown>) {
    return screen.container.queryAll(instance =>
        Object.entries(match).every(([key, expected]) => {
            const actual = instance.props[key];
            if (expected === Function) return typeof actual === "function";
            if (expected === undefined) return key in instance.props;
            return Object.is(actual, expected) || JSON.stringify(actual) === JSON.stringify(expected);
        }),
    );
}

export function byProps(match: Record<string, unknown>) {
    const found = allByProps(match);
    if (found.length !== 1) throw new Error(`Expected one element with ${JSON.stringify(Object.keys(match))}, found ${found.length}`);
    return found[0];
}
