import React, { useState, useEffect } from 'react';
import { useInbox } from '../context/InboxContext';
import { X, Sparkles, RefreshCw, CheckSquare, AlertTriangle, Inbox, Check } from 'lucide-react';

interface ProjectSummaryModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const ProjectSummaryModal: React.FC<ProjectSummaryModalProps> = ({ isOpen, onClose }) => {
  const {
    activeProject,
    projectInboxes,
    filteredThreads,
    followUps,
    addFollowUpItems,
    toggleFollowUpItem,
    selectedProjectId,
  } = useInbox();
  const [summaryData, setSummaryData] = useState<{
    overview?: string;
    summary?: string;
    urgentAlert?: string | null;
    keyPoints?: string[];
    actionItems?: string[];
  } | null>(null);
  const [summaryScopeId, setSummaryScopeId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [checkedItems, setCheckedItems] = useState<Record<number, boolean>>({});
  const scopeKey = activeProject?.id || 'all';

  const fetchSummary = async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/ai/project-summary', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectName: activeProject?.name || 'All Inboxes',
          inboxes: projectInboxes.map((i) => ({
            name: i.name,
            email: i.email,
            role: i.role,
            channel: i.channel,
          })),
          threads: filteredThreads.slice(0, 15).map((t) => ({
            id: t.id,
            subject: t.subject,
            role: t.inboxRole,
            channel: t.channel,
            snippet: t.snippet,
            isRead: t.isRead,
            decision: t.decision,
          })),
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setErrorMsg(data.error || 'Could not generate AI briefing right now.');
        return;
      }
      setSummaryData(data);
      setSummaryScopeId(scopeKey);
      setCheckedItems({});
      if (Array.isArray(data.actionItems) && data.actionItems.length > 0) {
        addFollowUpItems(data.actionItems, activeProject?.id || selectedProjectId);
      }
    } catch (err: any) {
      console.error(err);
      setErrorMsg(err?.message || 'Failed to connect to AI briefing service.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (isOpen && (summaryScopeId !== scopeKey || !summaryData) && !loading) {
      void fetchSummary();
    }
  }, [isOpen, scopeKey]);

  if (!isOpen) return null;

  const stickyFollowUps = followUps.filter(
    (f) => selectedProjectId === 'all' || f.projectId === 'all' || f.projectId === selectedProjectId || (activeProject && f.projectId === activeProject.id)
  );

  const toggleCheck = (idx: number) => {
    setCheckedItems((prev) => ({ ...prev, [idx]: !prev[idx] }));
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-sm p-4 animate-in fade-in duration-150">
      <div className="bg-white dark:bg-slate-900 rounded-3xl shadow-2xl border border-slate-200/80 dark:border-slate-800 w-full max-w-xl max-h-[85vh] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="p-4 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between bg-gradient-to-r from-indigo-50/70 to-purple-50/70 dark:from-indigo-950/40 dark:to-purple-950/40">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-xl bg-indigo-600 text-white flex items-center justify-center shadow-2xs">
              <Sparkles className="w-4 h-4" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-bold text-[#1f1f1f] font-sans">
                  AI Cross-Inbox Briefing
                </h3>
                <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-700 border border-indigo-200">
                  Clef Triage
                </span>
              </div>
              <p className="text-xs text-[#3c4043] font-medium">
                Synthesis for {activeProject?.name || 'All Connected Inboxes'}
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="text-slate-600 hover:text-black p-1.5 rounded-full hover:bg-slate-100 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Content */}
        <div className="p-4 overflow-y-auto space-y-4 text-xs flex-1">
          {loading ? (
            <div className="py-12 flex flex-col items-center justify-center text-center space-y-3">
              <RefreshCw className="w-8 h-8 text-indigo-600 animate-spin" />
              <p className="font-bold text-[#1f1f1f]">
                Analyzing recent emails across {projectInboxes.length} project inboxes...
              </p>
              <p className="text-xs text-[#3c4043] font-medium">
                Extracting open action items, customer requests, and administrative notifications.
              </p>
            </div>
          ) : errorMsg ? (
            <div className="p-4 rounded-xl bg-red-50 border border-red-200 text-red-800 text-xs font-medium text-center space-y-2">
              <p>{errorMsg}</p>
              <button
                type="button"
                onClick={fetchSummary}
                className="px-3 py-1 rounded-lg bg-red-600 text-white font-semibold hover:bg-red-700 cursor-pointer"
              >
                Retry
              </button>
            </div>
          ) : summaryData ? (
            <>
              {/* Urgent Alert Banner (when flagged by AI) */}
              {summaryData.urgentAlert && (
                <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-900 flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                  <div>
                    <h4 className="font-bold text-rose-950 text-[11px] uppercase tracking-wider">Urgent Attention</h4>
                    <p className="mt-0.5 font-medium leading-relaxed">{summaryData.urgentAlert}</p>
                  </div>
                </div>
              )}

              {/* Executive Overview */}
              <div className="p-3.5 rounded-lg bg-slate-50 border border-slate-300">
                <h4 className="font-bold text-indigo-900 mb-1 text-xs uppercase tracking-wider">
                  Executive Briefing
                </h4>
                <p className="text-[#1f1f1f] leading-relaxed font-medium">
                  {summaryData.overview || summaryData.summary || 'No executive summary returned.'}
                </p>
              </div>

              {/* Key Insights */}
              {summaryData.keyPoints && summaryData.keyPoints.length > 0 && (
                <div>
                  <h4 className="font-bold text-slate-800 dark:text-slate-200 mb-2 flex items-center gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 text-amber-500" />
                    Channel & Box Insights
                  </h4>
                  <ul className="space-y-1.5 pl-1">
                    {summaryData.keyPoints.map((pt, i) => (
                      <li
                        key={i}
                        className="p-2 rounded bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 flex items-start gap-2"
                      >
                        <span className="w-1.5 h-1.5 rounded-full bg-indigo-500 mt-1.5 shrink-0" />
                        <span>{pt}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {/* Action Items Checklist */}
              {summaryData.actionItems && summaryData.actionItems.length > 0 && (
                <div>
                  <h4 className="font-bold text-slate-800 dark:text-slate-200 mb-2 flex items-center gap-1.5">
                    <CheckSquare className="w-3.5 h-3.5 text-emerald-500" />
                    Action Items Checklist
                  </h4>
                  <div className="space-y-1.5">
                    {summaryData.actionItems.map((act, idx) => {
                      const isDone = !!checkedItems[idx];
                      return (
                        <div
                          key={idx}
                          onClick={() => toggleCheck(idx)}
                          className={`p-2 rounded cursor-pointer border transition flex items-center gap-2.5 ${
                            isDone
                              ? 'bg-emerald-50/60 dark:bg-emerald-950/20 border-emerald-200 dark:border-emerald-800/50 text-slate-400 line-through'
                              : 'bg-white dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200 hover:border-slate-300'
                          }`}
                        >
                          <div
                            className={`w-4 h-4 rounded border flex items-center justify-center shrink-0 ${
                              isDone
                                ? 'bg-emerald-600 border-emerald-600 text-white'
                                : 'border-slate-300 dark:border-slate-600'
                            }`}
                          >
                            {isDone && <Check className="w-3 h-3" />}
                          </div>
                          <span>{act}</span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {stickyFollowUps.length > 0 && (
                <div>
                  <h4 className="font-bold text-slate-800 dark:text-slate-200 mb-2 flex items-center gap-1.5">
                    <CheckSquare className="w-3.5 h-3.5 text-blue-500" />
                    Saved follow-ups
                  </h4>
                  <div className="space-y-1.5">
                    {stickyFollowUps.map((item) => (
                      <div
                        key={item.id}
                        onClick={() => toggleFollowUpItem(item.id)}
                        className={`p-2 rounded cursor-pointer border transition flex items-center gap-2.5 ${
                          item.done
                            ? 'bg-emerald-50/60 dark:bg-emerald-950/20 border-emerald-200 dark:border-emerald-800/50 text-slate-400 line-through'
                            : 'bg-white dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200 hover:border-slate-300'
                        }`}
                      >
                        <div
                          className={`w-4 h-4 rounded border flex items-center justify-center shrink-0 ${
                            item.done
                              ? 'bg-emerald-600 border-emerald-600 text-white'
                              : 'border-slate-300 dark:border-slate-600'
                          }`}
                        >
                          {item.done && <Check className="w-3 h-3" />}
                        </div>
                        <span>{item.text}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          ) : (
            <div className="text-center py-8 text-slate-500">
              No analysis available. Click regenerate to synthesize.
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="p-3 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between bg-slate-50/50 dark:bg-slate-800/40 text-xs">
          <button
            type="button"
            onClick={fetchSummary}
            disabled={loading}
            className="flex items-center gap-1.5 text-indigo-600 dark:text-indigo-400 font-medium hover:underline"
          >
            <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
            <span>Regenerate Analysis</span>
          </button>
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-1.5 bg-slate-800 hover:bg-slate-700 dark:bg-slate-700 dark:hover:bg-slate-600 text-white rounded-lg font-medium"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
};
