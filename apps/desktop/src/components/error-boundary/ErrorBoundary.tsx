import { Component, type ErrorInfo, type ReactNode } from "react";
import "./error-boundary.css";

interface Props {
    children: ReactNode;
    /** Changing it clears the error (e.g. the page, so navigating away recovers). */
    resetKey?: unknown;
}

interface State {
    error: Error | null;
    componentStack: string | null;
}

/**
 * Shows what broke instead of an empty window when a component throws while
 * rendering. The app's context menu is off, so without this there's no way to
 * see the error.
 */
export class ErrorBoundary extends Component<Props, State> {
    state: State = { error: null, componentStack: null };

    static getDerivedStateFromError(error: unknown): Partial<State> {
        return { error: error instanceof Error ? error : new Error(String(error)) };
    }

    componentDidCatch(error: unknown, info: ErrorInfo): void {
        console.error("Render error:", error, info.componentStack);
        this.setState({ componentStack: info.componentStack ?? null });
    }

    componentDidUpdate(previous: Props): void {
        if (this.state.error && previous.resetKey !== this.props.resetKey) {
            this.setState({ error: null, componentStack: null });
        }
    }

    render(): ReactNode {
        const { error, componentStack } = this.state;
        if (!error) return this.props.children;

        const details = [error.stack ?? `${error.name}: ${error.message}`, componentStack]
            .filter(Boolean)
            .join("\n\nComponents:");

        return (
            <div className="error-boundary" role="alert">
                <h1 className="error-boundary__title">Something went wrong</h1>
                <p className="error-boundary__message">{error.message}</p>
                <pre className="error-boundary__details">{details}</pre>
                <div className="error-boundary__actions">
                    <button
                        className="button button--secondary"
                        onClick={() => void navigator.clipboard.writeText(details).catch(() => {})}
                    >
                        Copy details
                    </button>
                    <button
                        className="button button--primary"
                        onClick={() => this.setState({ error: null, componentStack: null })}
                    >
                        Try again
                    </button>
                </div>
            </div>
        );
    }
}
