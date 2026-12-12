// Jira Triage Assistant — issue panel frontend (UI Kit, render: native).
//
// Shows, for the open issue:
//   1. a one-paragraph triage summary
//   2. the suggested priority (P0–P3 lozenge) with its score
//   3. the reasons behind that priority, in plain language
//   4. linked Confluence pages, if any
//   5. suggested next steps
// The panel asks the resolver (src/index.js) for the triage; all scoring
// is deterministic (see ../triage-rules/RULES.md), so the panel never
// invents a priority.

import ForgeUI, {
  render,
  Fragment,
  Text,
  Heading,
  SectionMessage,
  StatusLozenge,
  Button,
  useProductContext,
  useState,
  useEffect,
} from '@forge/ui';
import { invoke } from '@forge/bridge';

const LOZENGE_BY_PRIORITY = {
  P0: 'removed',
  P1: 'moved',
  P2: 'inprogress',
  P3: 'default',
};

const PRIORITY_MEANING = {
  P0: 'Drop everything and fix it now.',
  P1: 'Fix in the current sprint.',
  P2: 'Schedule in an upcoming sprint.',
  P3: 'Backlog — handle during grooming.',
};

const App = () => {
  const context = useProductContext();
  const issueKey =
    (context && context.extension && context.extension.issue && context.extension.issue.key) || '';
  const [triage, setTriage] = useState(null);
  const [error, setError] = useState(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = async () => {
    if (!issueKey) return;
    setRefreshing(true);
    setError(null);
    try {
      const data = await invoke('getTriage', { issueKey });
      setTriage(data);
    } catch (err) {
      setError('Could not load the triage for this issue. Try refreshing the panel.');
    } finally {
      setRefreshing(false);
    }
  };

  useEffect(() => {
    load();
  }, [issueKey]);

  if (error) {
    return (
      <Fragment>
        <SectionMessage title="Triage unavailable" appearance="warning">
          <Text>{error}</Text>
        </SectionMessage>
        <Button text="Try again" onClick={load} />
      </Fragment>
    );
  }

  if (!triage) {
    return (
      <Fragment>
        <Text>Reading this issue to prepare its triage…</Text>
      </Fragment>
    );
  }

  return (
    <Fragment>
      <Heading size="medium">Triage summary</Heading>
      <Text>{triage.summary}</Text>

      <Heading size="medium">Suggested priority</Heading>
      <StatusLozenge text={triage.priority.suggested} appearance={LOZENGE_BY_PRIORITY[triage.priority.suggested] || 'default'} />
      <Text>
        {PRIORITY_MEANING[triage.priority.suggested] || ''} Score {triage.priority.score} points — deterministic
        rules, no AI guesswork.
      </Text>

      {(triage.reasons || []).length > 0 && (
        <Fragment>
          <Heading size="small">Why this priority</Heading>
          {(triage.reasons || []).map((reason) => (
            <Text key={reason}>• {reason}</Text>
          ))}
        </Fragment>
      )}

      {(triage.linkedPages || []).length > 0 && (
        <Fragment>
          <Heading size="small">Linked Confluence pages</Heading>
          {(triage.linkedPages || []).map((page) => (
            <Text key={page.url}>• {page.title}</Text>
          ))}
        </Fragment>
      )}

      {(triage.actions || []).length > 0 && (
        <Fragment>
          <Heading size="small">Suggested next steps</Heading>
          {(triage.actions || []).map((action) => (
            <Text key={action}>• {action}</Text>
          ))}
        </Fragment>
      )}

      <Button text={refreshing ? 'Refreshing…' : 'Refresh triage'} onClick={load} disabled={refreshing} />
      <Text>
        Jira Triage Assistant triages with fixed rules only — it never calls a paid LLM.
      </Text>
    </Fragment>
  );
};

export const run = render(<App />);
