import "./settings.css";

import type { ReactNode } from "react";

import { Button, ChoiceChips, type Column, DataTable, Loaded, Page, Panel, Pill } from "../../ds";
import { useActions } from "../../state/actions";
import {
  type DaemonSettings,
  HOLDER_CHOICES,
  ROWS_CHOICES,
  SETTINGS_RANGE_CHOICES,
  THEME_CHOICES,
  type ConsoleSettings,
  useConsoleSettings,
  type SettingRowView,
  type SettingsView,
  useCopySetCommand,
  useDaemonSettings,
} from "../../state/settings";

const SIDEBAR_CHOICES = [
  { label: "Expanded", value: "expanded" },
  { label: "Collapsed", value: "collapsed" },
] as const;

export function SettingsScreen() {
  const console = useConsoleSettings();
  const daemon = useDaemonSettings();
  const copy = useCopySetCommand();
  const { run } = useActions();
  return (
    <SettingsBody
      console={console}
      daemon={daemon}
      copy={copy}
      edit={(row) => {
        if (row.edit !== undefined) void run(row.edit);
      }}
      restart={(view) => {
        if (view.restart !== undefined) void run(view.restart);
      }}
    />
  );
}

export function SettingsBody(props: {
  readonly console: ConsoleSettings;
  readonly daemon: DaemonSettings;
  readonly copy: (key: string, value: string) => void;
  readonly edit: (row: SettingRowView) => void;
  readonly restart: (view: SettingsView) => void;
}) {
  return (
    <Page title="Settings">
      <div className="settings-stack">
        <ConsoleCard settings={props.console} />
        <DaemonCard
          daemon={props.daemon}
          edit={props.edit}
          copy={props.copy}
          restart={props.restart}
        />
      </div>
    </Page>
  );
}

function Row(props: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="settings-row">
      <span className="settings-label">{props.label}</span>
      {props.children}
    </div>
  );
}

function ConsoleCard({ settings }: { readonly settings: ConsoleSettings }) {
  const { change } = settings;
  const values = settings.settings;
  return (
    <Panel title="Console">
      <p className="muted settings-note">Kept in this browser.</p>
      <Row label="Theme">
        <ChoiceChips
          legend="Theme"
          choices={THEME_CHOICES}
          value={values.theme}
          onChange={(theme) => change({ theme })}
        />
      </Row>
      <Row label="Sidebar">
        <ChoiceChips
          legend="Sidebar"
          choices={SIDEBAR_CHOICES}
          value={settings.sidebarCollapsed ? "collapsed" : "expanded"}
          onChange={(choice) => settings.setSidebarCollapsed(choice === "collapsed")}
        />
      </Row>
      <Row label="Default range">
        <ChoiceChips
          legend="Default range for Overview and Activity"
          choices={SETTINGS_RANGE_CHOICES}
          value={values.range}
          onChange={(range) => change({ range })}
        />
      </Row>
      <Row label="Rows per page">
        <ChoiceChips
          legend="Rows per page"
          choices={ROWS_CHOICES}
          value={`${values.rows}`}
          onChange={(rows) => change({ rows: Number(rows) as 25 | 50 | 100 })}
        />
      </Row>
      <Row label="Holder ids">
        <ChoiceChips
          legend="Holder ids"
          choices={HOLDER_CHOICES}
          value={values.holders}
          onChange={(holders) => change({ holders })}
        />
      </Row>
    </Panel>
  );
}

function DaemonCard(props: {
  readonly daemon: DaemonSettings;
  readonly edit: (row: SettingRowView) => void;
  readonly copy: (key: string, value: string) => void;
  readonly restart: (view: SettingsView) => void;
}) {
  const { copy, daemon, edit, restart } = props;
  return (
    <Panel title="Daemon">
      {daemon.kind === "forbidden" ? (
        <p className="muted">Your token cannot read this daemon&apos;s settings.</p>
      ) : daemon.kind === "older" ? (
        <p className="muted">This daemon is too old to report its settings.</p>
      ) : (
        <Loaded view={daemon.view}>
          {(view) => (
            <>
              <p className="muted settings-note">
                {view.readOnly
                  ? "Redacted running configuration."
                  : "Changes are written to config.json on the daemon's machine."}
              </p>
              {view.fileProblem === undefined ? null : (
                <p className="settings-problem">{view.fileProblem}</p>
              )}
              {view.httpNote === undefined ? null : (
                <p className="muted settings-note">{view.httpNote}</p>
              )}
              {view.restart === undefined ? null : (
                <Button onClick={() => restart(view)}>Restart daemon</Button>
              )}
              <SettingsTable rows={view.rows} edit={edit} copy={copy} />
            </>
          )}
        </Loaded>
      )}
    </Panel>
  );
}

function SettingsTable(props: {
  readonly rows: readonly SettingRowView[];
  readonly edit: (row: SettingRowView) => void;
  readonly copy: (key: string, value: string) => void;
}) {
  const { copy, edit, rows } = props;
  const columns: readonly Column<SettingRowView>[] = [
    {
      header: "Key",
      mono: true,
      cell: (row) => (
        <>
          <span title={row.key}>{row.key}</span>
          {row.default === undefined ? null : (
            <span className="muted settings-sub">{row.default}</span>
          )}
        </>
      ),
    },
    {
      header: "Value",
      mono: true,
      width: "30%",
      drop: 2,
      cell: (row) => (
        <>
          <span title={row.value}>{row.value}</span>
          {row.saved === undefined ? null : <span className="muted settings-sub">{row.saved}</span>}
        </>
      ),
    },
    {
      header: "When",
      width: "140px",
      drop: 1,
      cell: (row) =>
        row.when === undefined ? null : (
          <Pill
            tone={row.when === "Restart pending" ? "warn" : "idle"}
            plain={row.when !== "Restart pending"}
          >
            {row.when}
          </Pill>
        ),
    },
    {
      header: "Edit",
      hideHeader: true,
      width: "88px",
      cell: (row) => (
        <>
          {row.copyValue === undefined ? null : (
            <Button
              small
              variant="quiet"
              aria-label={`Copy the command to set ${row.key}`}
              onClick={() => copy(row.key, row.copyValue ?? "")}
            >
              Copy
            </Button>
          )}
          {row.edit === undefined ? null : (
            <Button small variant="quiet" aria-label={`Edit ${row.key}`} onClick={() => edit(row)}>
              Edit
            </Button>
          )}
        </>
      ),
    },
  ];
  return (
    <DataTable
      label="Daemon settings"
      rows={rows}
      columns={columns}
      rowId={(row) => row.id}
      groupBy={(row) => ({ id: row.section, label: row.section })}
      empty="The daemon reports no settings."
      footer="count"
      className="settings-config"
    />
  );
}
