import "./inbox.css";

import {
  Button,
  ButtonLink,
  ChoiceChips,
  ActionBar,
  Drawer,
  Empty,
  Facts,
  focusAfterClosing,
  Link,
  Loaded,
  Page,
  Panel,
  RowMenu,
  Status,
  StatusDot,
  Toolbar,
} from "../../ds";
import {
  INBOX_FILTERS,
  type InboxEvent,
  type InboxFilter,
  type InboxPage,
  type InboxRow,
  type InboxRowActions,
  useInbox,
  useInboxActions,
  useInboxDrawer,
} from "../../state/inbox";

const GROUP_ORDER = ["Broken", "Needs a look", "Heads-up"] as const;

export function InboxScreen() {
  const { choose, filter, rows, urlId, view } = useInbox();
  const { close, fromList } = useInboxDrawer(urlId);
  const actionsOf = useInboxActions();
  const drawerActions = (row: InboxRow | undefined) =>
    row === undefined ? null : (
      <ActionBar label={`Actions for ${row.subject}`} entries={actionsOf(row).menu} />
    );
  return (
    <Page title="Inbox">
      <Toolbar
        start={
          <ChoiceChips
            legend="Filter Inbox"
            choices={INBOX_FILTERS}
            value={filter}
            onChange={choose}
          />
        }
      />
      <Loaded view={view}>
        {(page) => (
          <>
            <InboxBody rows={rows(page)} filter={filter} actionsOf={actionsOf} />
            {urlId === undefined ? null : (
              <Drawer
                key={urlId}
                title={typeof page.shown === "object" ? page.shown.title : "Inbox item"}
                actions={drawerActions(rows(page).find((row) => row.key === urlId))}
                onClose={close}
                finalFocus={() =>
                  focusAfterClosing({
                    fromList,
                    links: "main .inbox-list a",
                    path: `/inbox/${encodeURIComponent(urlId)}`,
                  })
                }
              >
                <InboxDrawerBody shown={page.shown} ended={page.ended} />
              </Drawer>
            )}
          </>
        )}
      </Loaded>
    </Page>
  );
}

export function InboxBody(props: {
  readonly rows: readonly InboxRow[];
  readonly filter: InboxFilter;
  readonly actionsOf?: (row: InboxRow) => InboxRowActions;
}) {
  const { actionsOf, filter, rows } = props;
  if (rows.length === 0) {
    return (
      <div className="table-card">
        <p className="muted table-empty">
          {filter === "all" ? "Nothing needs you." : "Nothing in this group."}
        </p>
      </div>
    );
  }
  return (
    <>
      {GROUP_ORDER.map((group) => {
        const inGroup = rows.filter((row) => row.group === group);
        return inGroup.length === 0 ? null : (
          <Panel key={group} title={group} flush>
            <ul className="inbox-list">
              {inGroup.map((row) => (
                <li key={row.key} className="inbox-item">
                  <Link to={row.to} className="inbox-row">
                    <StatusDot tone={row.tone} label={row.word} />
                    <span className="inbox-word">{row.word}</span>
                    <span className="inbox-subject" title={row.subject}>
                      {row.subject}
                    </span>
                  </Link>
                  {actionsOf === undefined ? null : (
                    <InboxActions row={row} actions={actionsOf(row)} />
                  )}
                </li>
              ))}
            </ul>
          </Panel>
        );
      })}
    </>
  );
}

function InboxActions(props: { readonly row: InboxRow; readonly actions: InboxRowActions }) {
  const { actions, row } = props;
  const rest = actions.menu.filter((entry) => entry.key !== actions.fix?.key);
  return (
    <span className="inbox-actions">
      {actions.fix === undefined ? null : (
        <Button variant="secondary" disabled={actions.fix.disabled} onClick={actions.fix.onSelect}>
          {actions.fix.label}
        </Button>
      )}
      <RowMenu label={`Actions for ${row.subject}`} entries={rest} />
    </span>
  );
}

// why: an address can name an item the daemon has since cleared; the drawer says so instead of
// keeping the details it last held.
function InboxDrawerBody(props: {
  readonly shown: InboxPage["shown"];
  readonly ended: string | undefined;
}) {
  const { ended, shown } = props;
  if (typeof shown !== "object") {
    return (
      <>
        {ended === undefined ? null : <p className="muted drawer-note">{ended}</p>}
        <p className="muted drawer-note">This is no longer in the Inbox.</p>
      </>
    );
  }
  return (
    <div className="inbox-drawer">
      <section className="card inbox-what" aria-label="What happened">
        <p>
          <Status tone={shown.tone}>{shown.word}</Status>
        </p>
        <p>{shown.what}</p>
      </section>
      <div role="group" aria-label="Facts">
        <Facts facts={shown.facts} />
      </div>
      <ButtonLink to={shown.about.to}>{shown.about.open}</ButtonLink>
      <Panel title="Recent events" flush>
        <EventList events={shown.events} />
      </Panel>
    </div>
  );
}

function EventList({ events }: { readonly events: readonly InboxEvent[] }) {
  if (events.length === 0) return <Empty>No events in the last hour.</Empty>;
  return (
    <ul className="inbox-events">
      {events.map((event) => (
        <li key={event.key}>
          <Link to={event.to} className="inbox-event">
            <span className="mono muted">{event.time}</span>
            <span
              className={event.tone === undefined ? "mono" : `mono inbox-event-${event.tone}`}
              title={event.name}
            >
              {event.name}
            </span>
            <span className="inbox-event-text" title={event.text}>
              {event.text}
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
