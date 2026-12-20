import { useEffect, useState } from "react";
import { call, reason, type Data } from "./data";
import { Button, Copy, Working } from "./ui";

function cause(failure: string, port: string) {
  if (failure.includes("Cannot lock data directory"))
    return "Another copy of the daemon is using this data folder. Close it, then start this one.";
  if (failure.includes("Address already in use"))
    return `Another program is using port ${port} or the one peers connect to. Close it, then start the daemon.`;
  if (failure.includes("ENOENT"))
    return "The daemon program is missing from this installation. Build or reinstall MindCluster.";
  return failure.replace(/\.?$/, ".");
}

export function Disconnected({ onStarted }: { onStarted: () => void }) {
  const [info, know] = useState<Data>();
  const [failure, fail] = useState("");
  const [starting, wait] = useState(false);
  const ask = () =>
    call("daemon").then((d) => {
      know(d);
      fail(d.failure);
    });
  useEffect(() => {
    ask();
  }, []);
  const address = info?.endpoint.replace("http://", "") ?? "";
  const port = address.split(":")[1];
  return (
    <div className="page">
      <div className="start" style={{ maxWidth: 640 }}>
        <div className="stack">
          <h1 className="display">Can’t reach the daemon</h1>
          <p className="prose muted">
            Nothing answered at <span className="code">{address}</span>. Apps
            can’t send requests through this machine until the daemon is back.
            Deployed models stay loaded, and other peers carry on without it.
          </p>
        </div>
        <div className="stack wide">
          {failure && !starting && (
            <div className="note" role="alert">
              The last start failed. {cause(failure, port)}
            </div>
          )}
          <div className="row" style={{ columnGap: 16 }}>
            <Button
              variant="primary"
              size="lg"
              disabled={starting}
              onClick={async () => {
                wait(true);
                try {
                  await call("start");
                  onStarted();
                } catch (e) {
                  await ask();
                  fail(reason(e));
                } finally {
                  wait(false);
                }
              }}
            >
              Start daemon
            </Button>
            {starting && <Working>Starting mindclusterd</Working>}
          </div>
        </div>
        <section
          className="stack wide"
          style={{
            paddingTop: "var(--space-6)",
            borderTop: "1px solid var(--line)",
          }}
        >
          <h2 className="heading">If it won’t start</h2>
          <p>
            <span className="strong">Another copy is running.</span>{" "}
            <span className="muted">
              Only one daemon can use a data folder. Close the other one first.
            </span>
          </p>
          <p>
            <span className="strong">Another program has the port.</span>{" "}
            <span className="muted">
              Free port {port}, or choose a different one in the daemon’s
              configuration.
            </span>
          </p>
          <p>
            <span className="strong">Something else.</span>{" "}
            <span className="muted">
              Run it in a terminal to read the error:
            </span>
          </p>
          {info && (
            <div className="copybox">
              <span className="code wrap">{info.command}</span>
              <Copy text={info.command} />
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
