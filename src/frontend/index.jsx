// Jira Triage Assistant — issue panel frontend (UI Kit 2, render: native).
//
// Shows, for the open issue:
//   1. a one-paragraph triage summary
//   2. the suggested priority (P0–P3 lozenge) with its score
//   3. the reasons behind that priority, in plain language
//   4. linked Confluence pages, if any
//   5. suggested next steps
// The panel asks the resolver (src/index.js) for the triage; all scoring
// is deterministic, so the panel never invents a priority.
//
// NOTE: manifest.yml uses `render: native`, which is UI Kit 2 — the
// frontend must use @forge/react + ForgeReconciler and React hooks.
// The old @forge/ui (UI Kit 1) frontend never rendered under
// render: native (panel stuck on grey skeleton bars).

import React, { useState, useEffect, useCallback, useRef } from 'react';
import ForgeReconciler, {
  Text,
  Heading,
  SectionMessage,
  Lozenge,
  Button,
  Stack,
  useProductContext,
} from '@forge/react';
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
  // Sequence of the latest load: navigating to another issue (or a slow
  // refresh racing a newer load) must never let an older response land
  // last and show one issue's triage on another issue.
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    // Bump the sequence even when there is no issue key: navigating
    // away to a context without one must invalidate any in-flight
    // load, or its late response would land and show the previous
    // issue's triage.
    const seq = ++loadSeq.current;
    if (!issueKey) {
      setRefreshing(false);
      return;
    }
    setRefreshing(true);
    setError(null);
    try {
      const data = await invoke('getTriage'); // resolver reads the issue key from context, not the payload
      if (seq !== loadSeq.current) return; // superseded while in flight
      setTriage(data);
    } catch (err) {
      if (seq !== loadSeq.current) return;
      setError(`Could not load the triage for this issue. ${err && err.message ? err.message : 'Try refreshing the panel.'}`);
    } finally {
      if (seq === loadSeq.current) setRefreshing(false);
    }
  }, [issueKey]);

  useEffect(() => {
    // New issue: clear the previous issue's triage before loading, so
    // the panel never displays it under the wrong issue while the
    // resolver runs. (Refresh calls load() directly and keeps data.)
    setTriage(null);
    setError(null);
    load();
    // Invalidate any in-flight load on issue change / unmount so a
    // late response can never set state for the wrong issue.
    return () => {
      loadSeq.current++;
    };
  }, [load]);

  if (error && !triage) {
    return (
      <Stack space="space.100">
        <SectionMessage title="Triage unavailable" appearance="warning">
          <Text>{error}</Text>
        </SectionMessage>
        <Button onClick={load}>Try again</Button>
      </Stack>
    );
  }

  if (!triage) {
    return <Text>Reading this issue to prepare its triage…</Text>;
  }

  const priority = (triage.priority && triage.priority.suggested) || 'P3';
  const score = triage.priority && triage.priority.score;

  return (
    <Stack space="space.100">
      {error && (
        <SectionMessage title="Refresh failed" appearance="warning">
          <Text>{`${error} Showing the previous triage.`}</Text>
        </SectionMessage>
      )}
      <Heading as="h3" size="medium">Triage summary</Heading>
      <Text>{triage.summary}</Text>

      <Heading as="h3" size="medium">Suggested priority</Heading>
      <Lozenge appearance={LOZENGE_BY_PRIORITY[priority] || 'default'}>{priority}</Lozenge>
      <Text>
        {`${PRIORITY_MEANING[priority] || ''} Score ${score} points — deterministic rules, no AI guesswork.`}
      </Text>

      {(triage.reasons || []).length > 0 && (
        <Stack space="space.050">
          <Heading as="h4" size="small">Why this priority</Heading>
          {(triage.reasons || []).map((reason) => (
            <Text key={reason}>{`• ${reason}`}</Text>
          ))}
        </Stack>
      )}

      {(triage.linkedPages || []).length > 0 && (
        <Stack space="space.050">
          <Heading as="h4" size="small">Linked Confluence pages</Heading>
          {(triage.linkedPages || []).map((page) => (
            <Text key={page.url}>{`• ${page.title}`}</Text>
          ))}
        </Stack>
      )}

      {(triage.actions || []).length > 0 && (
        <Stack space="space.050">
          <Heading as="h4" size="small">Suggested next steps</Heading>
          {(triage.actions || []).map((action) => (
            <Text key={action}>{`• ${action}`}</Text>
          ))}
        </Stack>
      )}

      <Button onClick={load} isDisabled={refreshing}>
        {refreshing ? 'Refreshing…' : 'Refresh triage'}
      </Button>
      <Text>
        Jira Triage Assistant triages with fixed rules only — it never calls a paid LLM.
      </Text>
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
