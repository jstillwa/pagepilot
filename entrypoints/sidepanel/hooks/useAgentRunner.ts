import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import type {
  AgentOrchestrator,
  HitlDecision,
} from '../../../src/agent/orchestrator';
import type {
  AgentSessionStore,
  SessionCheckpoint,
} from '../../../src/agent/session-store';
import type { AgentMode } from '../../../src/driver/types';
import type { MockScript } from '../../../src/llm/types';
import type { DomainPolicyDecision } from '../../../src/safety/domain-policy';
import { loadMockScriptOverride, type SidePanelUiSettings } from '../storage';
import {
  applyOrchestratorEvent,
  buildRunErrorNotice,
  createItemId,
  finalizeStaleTranscriptItems,
  type TranscriptItem,
} from '../transcript';
import type { ActiveTabSummary } from './useActiveTab';

export interface UseAgentRunnerParams {
  orchestrator: AgentOrchestrator;
  sessionStore: AgentSessionStore;
  settings: SidePanelUiSettings;
  mockScriptOverride: MockScript | undefined;
  activeTab: ActiveTabSummary | null;
  domainDecision: DomainPolicyDecision | null;
}

type RunSpec =
  | { kind: 'start'; goal: string; tabId: number }
  | { kind: 'resume'; checkpoint: SessionCheckpoint };

export function useAgentRunner({
  orchestrator,
  sessionStore,
  settings,
  mockScriptOverride,
  activeTab,
  domainDecision,
}: UseAgentRunnerParams) {
  const [mode, setMode] = useState<AgentMode>('read');
  const [isRunning, setIsRunning] = useState(false);
  const [transcript, setTranscript] = useState<TranscriptItem[]>([]);
  const [resumableCheckpoint, setResumableCheckpoint] =
    useState<SessionCheckpoint | null>(null);

  const stopRequestedRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    void sessionStore
      .getLatestResumableCheckpoint()
      .then((cp) => {
        if (!cancelled) setResumableCheckpoint(cp);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [sessionStore]);

  useEffect(() => {
    return orchestrator.subscribe((event) => {
      if (event.type === 'run_started' && stopRequestedRef.current) {
        orchestrator.stop('Stopped by user');
      }
      setTranscript((prev) => applyOrchestratorEvent(prev, event));
    });
  }, [orchestrator]);

  const executeRun = useCallback(
    async (spec: RunSpec) => {
      stopRequestedRef.current = false;
      setIsRunning(true);
      setResumableCheckpoint(null);
      if (spec.kind === 'start') {
        setTranscript((prev) => [
          ...prev,
          { kind: 'user', id: createItemId('user'), text: spec.goal },
        ]);
      }

      try {
        const effectiveMockScript =
          settings.providerId === 'mock'
            ? ((await loadMockScriptOverride()) ?? mockScriptOverride)
            : undefined;

        if (stopRequestedRef.current) {
          setTranscript((prev) => [
            ...prev,
            {
              kind: 'notice',
              id: createItemId('abort'),
              tone: 'warn',
              text: 'Run stopped (USER_ABORTED): Stopped by user.',
            },
          ]);
          return;
        }

        const baseOptions = {
          mode,
          providerId: settings.providerId,
          model: settings.model,
          customBaseUrl: settings.customBaseUrl || undefined,
          domainPolicy: settings.domainPolicy,
          maxTurns: settings.maxTurns,
          ...(effectiveMockScript ? { mockScript: effectiveMockScript } : {}),
        };

        if (spec.kind === 'start') {
          await orchestrator.run({
            ...baseOptions,
            goal: spec.goal,
            tabId: spec.tabId,
          });
        } else {
          await orchestrator.resume({
            ...baseOptions,
            sessionId: spec.checkpoint.sessionId,
          });
        }
      } catch (err) {
        const isResume = spec.kind === 'resume';
        setTranscript((prev) => [
          ...finalizeStaleTranscriptItems(
            prev,
            isResume ? 'Cancelled (resume error).' : 'Cancelled (run error).',
          ),
          buildRunErrorNotice(err, isResume),
        ]);
      } finally {
        stopRequestedRef.current = false;
        setIsRunning(false);
      }
    },
    [mode, mockScriptOverride, orchestrator, settings],
  );

  const handleModeChange = useCallback(
    async (nextMode: AgentMode) => {
      setMode(nextMode);
      if (!isRunning) return;
      try {
        await orchestrator.setMode(nextMode);
      } catch (err) {
        setTranscript((prev) => [...prev, buildRunErrorNotice(err, false)]);
      }
    },
    [isRunning, orchestrator],
  );

  const handleStartRun = useCallback(
    (rawGoal: string): boolean => {
      const goal = rawGoal.trim();
      if (!goal || isRunning) return false;

      if (!activeTab) {
        setTranscript((prev) => [
          ...prev,
          {
            kind: 'notice',
            id: createItemId('err'),
            tone: 'err',
            text: 'No active browser tab is available to inspect.',
          },
        ]);
        return false;
      }

      if (domainDecision && !domainDecision.allowed) {
        setTranscript((prev) => [
          ...prev,
          {
            kind: 'notice',
            id: createItemId('err'),
            tone: 'err',
            text:
              domainDecision.detail ??
              'Current tab is blocked by domain policy.',
          },
        ]);
        return false;
      }

      void executeRun({ kind: 'start', goal, tabId: activeTab.id });
      return true;
    },
    [activeTab, domainDecision, executeRun, isRunning],
  );

  const handleResumeCheckpoint = useCallback(() => {
    if (!resumableCheckpoint || isRunning) return;
    void executeRun({ kind: 'resume', checkpoint: resumableCheckpoint });
  }, [executeRun, isRunning, resumableCheckpoint]);

  const handleDiscardCheckpoint = useCallback(() => {
    if (!resumableCheckpoint) return;
    const { sessionId } = resumableCheckpoint;
    setResumableCheckpoint(null);
    void sessionStore.deleteCheckpoint(sessionId).catch(() => {});
  }, [resumableCheckpoint, sessionStore]);

  const handleStopRun = useCallback(() => {
    stopRequestedRef.current = true;
    orchestrator.stop('Stopped by user');
  }, [orchestrator]);

  const handleHitlResolve = useCallback(
    (requestId: string, decision: HitlDecision) => {
      orchestrator.submitHitlDecision(requestId, decision);
    },
    [orchestrator],
  );

  return {
    mode,
    isRunning,
    transcript,
    resumableCheckpoint,
    handleModeChange,
    handleStartRun,
    handleResumeCheckpoint,
    handleDiscardCheckpoint,
    handleStopRun,
    handleHitlResolve,
  };
}
