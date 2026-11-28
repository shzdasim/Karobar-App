import React from "react";

export default class LazyErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error) {
    return { hasError: true, error };
  }

  componentDidCatch(error, info) {
    if (typeof console !== "undefined" && console.error) {
      console.error("[LazyErrorBoundary] Failed to render lazy module:", error, info);
    }
  }

  handleRetry = () => {
    this.setState({ hasError: false, error: null });
    this.props.onReset?.();
  };

  render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    if (this.props.fallback !== undefined) {
      return this.props.fallback;
    }

    if (this.props.inline) {
      return null;
    }

    return (
      <div className="min-h-[60vh] flex items-center justify-center p-6">
        <div className="g-card max-w-md w-full p-6 text-center space-y-4">
          <h2 className="text-base font-semibold text-[var(--workspace-ink)]">
            Unable to load screen
          </h2>
          <p className="text-xs text-[var(--workspace-muted)]">
            A required view module failed to load. Please retry or reload the application.
          </p>
          <div className="flex items-center justify-center gap-2">
            <button
              type="button"
              onClick={this.handleRetry}
              className="theme-btn-primary px-4 py-2 text-xs font-semibold rounded-lg cursor-pointer"
            >
              Retry
            </button>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="px-4 py-2 text-xs font-semibold rounded-lg border border-[var(--workspace-border)] text-[var(--workspace-ink)] cursor-pointer"
            >
              Reload App
            </button>
          </div>
        </div>
      </div>
    );
  }
}
