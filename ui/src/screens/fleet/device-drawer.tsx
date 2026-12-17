import "./fleet.css";

import { ActionBar, ButtonLink, Drawer, Facts, Link, Loaded, Status } from "../../ds";
import { useDeviceEnded } from "../../state/ended";
import { useLeaseDrawerMenu } from "../../state/leases";
import { streamPath } from "../../state/navigation";
import {
  type DeviceRow,
  useDeviceActions,
  useDeviceDrawer,
  useLeaseUdid,
} from "../../state/workers";

// why: the drawer opens at once, titled "Device" until the worker's page arrives, and says so when
// the worker no longer lists the device, so an address that outlives its device still lands
// somewhere.
export function DeviceDrawer(props: { readonly workerId: string; readonly deviceId: string }) {
  const { deviceId, workerId } = props;
  const { close, view } = useDeviceDrawer(workerId, deviceId);
  const device = view.kind === "ready" ? view.data : undefined;
  const ended = useDeviceEnded(workerId, deviceId);
  return (
    <Drawer
      title={device === undefined ? "Device" : `${device.model} ${device.runtime}`}
      actions={
        device === undefined ? null : (
          <>
            <ButtonLink to={streamPath(workerId, deviceId)}>Watch</ButtonLink>
            {device.lease === undefined ? null : <LeaseActions leaseId={device.lease.id} />}
            <DeviceActions workerId={workerId} device={device} />
          </>
        )
      }
      onClose={close}
      finalFocus={() => focusAfterClosing(workerId, deviceId)}
    >
      {view.kind === "ready" && device === undefined ? (
        <p className="muted device-drawer-body">
          {ended === undefined ? null : `${ended} `}This device is gone.
        </p>
      ) : (
        <Loaded view={view}>
          {(row) => (row === undefined ? null : <DeviceFacts device={row} />)}
        </Loaded>
      )}
    </Drawer>
  );
}

function DeviceActions(props: { readonly workerId: string; readonly device: DeviceRow }) {
  const entries = useDeviceActions(props.workerId)(props.device);
  return <ActionBar label={`Actions for ${props.device.model}`} entries={entries} />;
}

function LeaseActions({ leaseId }: { readonly leaseId: string }) {
  const { entries, label } = useLeaseDrawerMenu(leaseId);
  return <ActionBar label={label} entries={entries} />;
}

function DeviceFacts({ device }: { readonly device: DeviceRow }) {
  return device.lease === undefined ? (
    <FactList device={device} udid={device.udid} />
  ) : (
    <LeasedFactList device={device} leaseId={device.lease.id} />
  );
}

function LeasedFactList({
  device,
  leaseId,
}: {
  readonly device: DeviceRow;
  readonly leaseId: string;
}) {
  const udid = useLeaseUdid(leaseId);
  return <FactList device={device} udid={udid ?? device.udid} />;
}

function FactList({
  device,
  udid,
}: {
  readonly device: DeviceRow;
  readonly udid: string | undefined;
}) {
  return (
    <div className="device-drawer-body">
      <Facts
        facts={[
          { label: "Model", value: device.model },
          { label: "Runtime", value: <span className="mono">{device.runtime}</span> },
          {
            label: "State",
            value: <Status tone={device.status.tone}>{device.status.word}</Status>,
          },
          ...(device.baseline === undefined
            ? []
            : [{ label: "Baseline", value: <span className="mono">{device.baseline}</span> }]),
          ...(device.holder === undefined ? [] : [{ label: "Holder", value: device.holder.name }]),
          ...(device.lease === undefined
            ? []
            : [
                {
                  label: "Lease",
                  value: (
                    <Link to={device.lease.to}>
                      <span className="mono">{device.lease.id}</span>
                    </Link>
                  ),
                },
              ]),
          ...(device.cpuNow === undefined
            ? []
            : [{ label: "CPU now", value: <span className="mono">{device.cpuNow}</span> }]),
          ...(device.firstMinute === undefined
            ? []
            : [
                {
                  label: "First minute",
                  value: <span className="mono">{device.firstMinute}</span>,
                },
              ]),
          ...(udid === undefined
            ? []
            : [{ label: "UDID", value: <span className="mono">{udid}</span> }]),
        ]}
      />
    </div>
  );
}

// why: focus goes back to the row that opened the drawer, or to the page's heading when that row is
// gone or the drawer was loaded directly.
function focusAfterClosing(workerId: string, deviceId: string): HTMLElement | null {
  const prefix = `/fleet/${encodeURIComponent(workerId)}/${encodeURIComponent(deviceId)}`;
  const row = [...document.querySelectorAll<HTMLElement>("main .worker-device-name")].find((link) =>
    link.getAttribute("href")?.startsWith(prefix),
  );
  return row ?? document.querySelector<HTMLElement>("main h1");
}
