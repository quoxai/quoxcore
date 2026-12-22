/**
 * The exact `quox brand ...` command a person runs for a change this page does
 * not make. The page is read-only by design (CO P8): rule changes, archive and
 * the default brand are human CLI or admin actions, so instead of a button we
 * show the governed command, CLI first.
 */
export default function CliCommand({ command, children }) {
  return (
    <div className="qx-stack qx-stack--tight">
      {children && <span className="qx-hint qx-hint--sm">{children}</span>}
      <code className="qx-code" data-testid="brandq-cli">{command}</code>
    </div>
  );
}
