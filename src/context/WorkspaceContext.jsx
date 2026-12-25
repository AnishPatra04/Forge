import React, { createContext, useContext, useState, useCallback, useMemo, useRef, useEffect } from 'react';
import {
  isSupportedFile,
  getFileExtension,
  getFilePath,
  getFileNameFromPath,
} from '../constants/fileTypes.js';
import { SAMPLE_PROJECT_FILES } from '../constants/sampleProject.js';
import {
  extractAstMetadata,
  calculateStructuralMetrics,
  resolveFileDependencies,
} from '../utils/astParser';
import { chunkWorkspaceFiles } from '../utils/codeChunker.js';
import { createBm25Index, performHybridSearch } from '../utils/hybridSearch.js';
import { createVectorIndex, EMBEDDING_MODEL_ID } from '../utils/vectorIndex.js';
import { analyzeCodebaseArchitecture } from '../utils/architectureAnalyzer.js';
import { generateInterviewQuestions } from '../utils/interviewGenerator.js';
import { generateTestSuitePlan } from '../utils/testGenerator.js';
import { fetchGitHubRepository } from '../utils/githubClient.js';
import { workspaceStorage } from '../utils/workspaceStorage.js';
import {
  requestAssistantAnswer,
  syncWorkspace,
  checkAssistantHealth,
} from '../utils/ragPipeline.js';
import {
  validateReviewableFile,
  gatherSupportingContext,
  buildProjectReviewBatches,
  aggregateProjectReviewResults,
  requestFileReview,
  requestProjectBatchReview,
} from '../utils/codeReviewPipeline.js';
import {
  parseChangeDescription,
  resolveChangeTargets,
  traverseDependencyImpact,
  discoverTestIntelligence,
  collectBoundedImpactContext,
  collectDeterministicUncertainties,
  buildImpactGraphOverlay,
  requestImpactReasoning,
} from '../utils/changeImpactEngine.js';

const WorkspaceContext = createContext(null);

const INITIAL_GITHUB_IMPORT_STATE = {
  status: 'idle', // 'idle' | 'fetching' | 'parsing' | 'error'
  progress: { phase: '', completed: 0, total: 0, currentPath: '' },
  error: null,
};

const STORAGE_UNAVAILABLE_MESSAGE =
  'Persistent browser storage (IndexedDB) is unavailable. Your workspace will work in memory, but changes will not persist after refreshing or closing the browser.';

const INITIAL_EMBEDDING_STATUS = {
  status: 'idle', // 'idle' | 'loading_model' | 'indexing' | 'ready' | 'unavailable' | 'error'
  progress: { phase: '', completed: 0, total: 0, modelProgress: null },
  indexedChunkCount: 0,
  totalChunkCount: 0,
  error: null,
  modelId: EMBEDDING_MODEL_ID,
};

export function WorkspaceProvider({ children, vectorIndexFactory = createVectorIndex }) {
  const [projectName, setProjectName] = useState('Forge Core');
  const [files, setFiles] = useState([]);
  const [activeTab, setActiveTab] = useState('workspace');
  const [projectSource, setProjectSource] = useState({ type: 'local' });
  const [isGitHubModalOpen, setIsGitHubModalOpen] = useState(false);
  const [githubImportState, setGithubImportState] = useState(INITIAL_GITHUB_IMPORT_STATE);
  const [lastImportSummary, setLastImportSummary] = useState(null);
  const [isRestoringWorkspace, setIsRestoringWorkspace] = useState(true);
  const [storageStatus, setStorageStatus] = useState('initializing'); // 'initializing' | 'ready' | 'unavailable' | 'error'
  const [storageError, setStorageError] = useState(null);
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);
  const [restoreFailed, setRestoreFailed] = useState(false);

  const latestStateRef = useRef({ files: [], projectName: 'Forge Core', projectSource: { type: 'local' } });
  const restorePromiseRef = useRef(null);
  const restoreFailedRef = useRef(false);
  const latestMutationRevRef = useRef(0);
  const hasUnsavedChangesRef = useRef(false);
  const hasUserMutatedRef = useRef(false);
  const githubAbortControllerRef = useRef(null);
  const [activityLog, setActivityLog] = useState([
    {
      id: 'init-1',
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
      type: 'session',
      title: 'Workspace Initialized',
      detail: 'Started fresh FORGE session. Ready for project ingestion.',
    },
  ]);
  const [selectedFile, setSelectedFile] = useState(null);
  const [selectedLineRange, setSelectedLineRange] = useState(null);
  const [placeholderModal, setPlaceholderModal] = useState(null);

  // Search & vector index state
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState(null);
  const [isSearching, setIsSearching] = useState(false);
  const [searchMode, setSearchMode] = useState('hybrid'); // 'hybrid' | 'keyword' | 'semantic'
  const [lastSearchMeta, setLastSearchMeta] = useState(null);
  const [embeddingStatus, setEmbeddingStatus] = useState(INITIAL_EMBEDDING_STATUS);

  // AI Assistant (RAG) session state
  const [assistantMessages, setAssistantMessages] = useState([]);
  const [isAssistantLoading, setIsAssistantLoading] = useState(false);
  const [assistantError, setAssistantError] = useState(null);
  const [assistantBackendStatus, setAssistantBackendStatus] = useState({
    checked: false,
    reachable: false,
    geminiConfigured: false,
    model: null,
    error: null,
  });

  // AI Code Review session state
  const [codeReviewResult, setCodeReviewResult] = useState(null);
  const [isReviewingCode, setIsReviewingCode] = useState(false);
  const [codeReviewProgress, setCodeReviewProgress] = useState(null);
  const [codeReviewError, setCodeReviewError] = useState(null);

  // Change Impact Simulator session state
  const [impactAnalysis, setImpactAnalysis] = useState(null);
  const [impactHistory, setImpactHistory] = useState([]);
  const [isAnalyzingImpact, setIsAnalyzingImpact] = useState(false);
  const [impactProgress, setImpactProgress] = useState(null);
  const [impactError, setImpactError] = useState(null);

  const vectorIndexRef = useRef(null);
  const workspaceEpochRef = useRef(0);
  const searchRequestSeqRef = useRef(0);
  const assistantRequestSeqRef = useRef(0);
  const assistantAbortControllerRef = useRef(null);
  const syncedWorkspaceRef = useRef({ files: null, workspaceId: null });
  const reviewRequestSeqRef = useRef(0);
  const reviewAbortControllerRef = useRef(null);
  const impactRequestSeqRef = useRef(0);
  const impactAbortControllerRef = useRef(null);
  const assistantMessagesRef = useRef([]);
  useEffect(() => {
    assistantMessagesRef.current = assistantMessages;
  }, [assistantMessages]);

  // Task E: Test Case Generation session state (kept in memory, never stored in IndexedDB)
  const [testSuiteResult, setTestSuiteResult] = useState(null);
  const [isGeneratingTests, setIsGeneratingTests] = useState(false);
  const [testGenerationError, setTestGenerationError] = useState(null);
  const [testReviewState, setTestReviewState] = useState({});
  const testGenerationSeqRef = useRef(0);

  const invalidateTestSuite = useCallback(() => {
    testGenerationSeqRef.current += 1;
    setIsGeneratingTests(false);
    setTestSuiteResult(null);
    setTestGenerationError(null);
    setTestReviewState({});
  }, []);

  const getVectorIndex = useCallback(() => {
    if (!vectorIndexRef.current) {
      vectorIndexRef.current = vectorIndexFactory();
    }
    return vectorIndexRef.current;
  }, [vectorIndexFactory]);

  const resetSearchAndVectorState = useCallback(() => {
    workspaceEpochRef.current += 1;
    searchRequestSeqRef.current += 1;
    assistantRequestSeqRef.current += 1;
    reviewRequestSeqRef.current += 1;
    impactRequestSeqRef.current += 1;
    if (assistantAbortControllerRef.current) {
      assistantAbortControllerRef.current.abort();
      assistantAbortControllerRef.current = null;
    }
    if (reviewAbortControllerRef.current) {
      reviewAbortControllerRef.current.abort();
      reviewAbortControllerRef.current = null;
    }
    if (impactAbortControllerRef.current) {
      impactAbortControllerRef.current.abort();
      impactAbortControllerRef.current = null;
    }
    setIsSearching(false);
    setSearchResults(null);
    setSearchQuery('');
    setLastSearchMeta(null);
    setAssistantMessages([]);
    setIsAssistantLoading(false);
    setAssistantError(null);
    setCodeReviewResult(null);
    setIsReviewingCode(false);
    setCodeReviewProgress(null);
    setCodeReviewError(null);
    setImpactAnalysis(null);
    setImpactHistory([]);
    setIsAnalyzingImpact(false);
    setImpactProgress(null);
    setImpactError(null);
    setSelectedLineRange(null);
    invalidateTestSuite();

    if (vectorIndexRef.current) {
      vectorIndexRef.current.clear();
      const viStatus = vectorIndexRef.current.getStatus();
      setEmbeddingStatus({
        status: viStatus.status === 'unavailable' ? 'unavailable' : 'idle',
        progress: { phase: '', completed: 0, total: 0, modelProgress: null },
        indexedChunkCount: 0,
        totalChunkCount: 0,
        error: viStatus.error || null,
        modelId: viStatus.modelId || EMBEDDING_MODEL_ID,
      });
    } else {
      setEmbeddingStatus(INITIAL_EMBEDDING_STATUS);
    }
  }, [invalidateTestSuite]);

  useEffect(() => {
    return () => {
      searchRequestSeqRef.current += 1;
      assistantRequestSeqRef.current += 1;
      testGenerationSeqRef.current += 1;
      reviewRequestSeqRef.current += 1;
      impactRequestSeqRef.current += 1;
      workspaceEpochRef.current += 1;
      if (assistantAbortControllerRef.current) {
        assistantAbortControllerRef.current.abort();
        assistantAbortControllerRef.current = null;
      }
      if (reviewAbortControllerRef.current) {
        reviewAbortControllerRef.current.abort();
        reviewAbortControllerRef.current = null;
      }
      if (impactAbortControllerRef.current) {
        impactAbortControllerRef.current.abort();
        impactAbortControllerRef.current = null;
      }
      if (vectorIndexRef.current) {
        vectorIndexRef.current.dispose();
        vectorIndexRef.current = null;
      }
    };
  }, []);

  const addActivity = useCallback((type, title, detail) => {
    const newEntry = {
      id: 'act-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
      type,
      title,
      detail,
    };
    setActivityLog((prev) => [newEntry, ...prev]);
  }, []);

  useEffect(() => {
    latestStateRef.current = { files, projectName, projectSource };
  }, [files, projectName, projectSource]);

  const handleStorageResult = useCallback((result, actionLabel, opRev, isFullSync = false) => {
    if (!result || result.ok) {
      if (isFullSync) {
        if (opRev >= latestMutationRevRef.current) {
          restoreFailedRef.current = false;
          setRestoreFailed(false);
          hasUnsavedChangesRef.current = false;
          setHasUnsavedChanges(false);
          setStorageStatus('ready');
          setStorageError(null);
        }
      } else if (
        !restoreFailedRef.current &&
        !hasUnsavedChangesRef.current &&
        opRev >= latestMutationRevRef.current
      ) {
        setStorageStatus('ready');
        setStorageError(null);
      }
      return;
    }

    hasUnsavedChangesRef.current = true;
    setHasUnsavedChanges(true);

    if (result.unavailable) {
      if (storageStatus !== 'unavailable') {
        setStorageError(STORAGE_UNAVAILABLE_MESSAGE);
        addActivity('import_warning', 'In-Memory Mode Only', STORAGE_UNAVAILABLE_MESSAGE);
      }
      setStorageStatus('unavailable');
      return;
    }

    const msg = `${actionLabel} could not be saved to browser storage (${result.error}). Your in-memory workspace remains active, but unsaved changes exist.`;
    setStorageStatus('error');
    setStorageError(msg);
    addActivity('import_warning', 'Storage Save Warning', msg);
  }, [storageStatus, addActivity]);

  const dismissStorageError = useCallback(() => {
    setStorageError(null);
  }, []);

  const waitForRestore = useCallback(async () => {
    if (restorePromiseRef.current) {
      await restorePromiseRef.current;
    }
    return latestStateRef.current;
  }, []);

  const applyRestoredResult = useCallback((result) => {
    if (!result.ok) {
      hasUnsavedChangesRef.current = true;
      setHasUnsavedChanges(true);
      if (result.unavailable) {
        restoreFailedRef.current = false;
        setRestoreFailed(false);
        setStorageStatus('unavailable');
        setStorageError(STORAGE_UNAVAILABLE_MESSAGE);
        addActivity('import_warning', 'In-Memory Mode Only', STORAGE_UNAVAILABLE_MESSAGE);
      } else {
        restoreFailedRef.current = true;
        setRestoreFailed(true);
        setStorageStatus('error');
        setStorageError(
          `Could not restore saved workspace (${result.error}). Retry restore or explicitly confirm overwriting saved data.`
        );
        addActivity(
          'import_warning',
          'Workspace Restore Failed',
          `Could not restore saved workspace from IndexedDB (${result.error}).`
        );
      }
      return false;
    }

    const savedFiles = Array.isArray(result.data?.files) ? result.data.files : [];
    const savedName = result.data?.projectName || 'Forge Core';
    const savedSource = result.data?.projectSource || { type: 'local' };
    const hasSavedData = savedFiles.length > 0 || savedName !== 'Forge Core' || savedSource.type !== 'local';

    if (hasUserMutatedRef.current && hasSavedData) {
      setStorageStatus('error');
      setStorageError(
        'Saved workspace is now readable, but you have newer in-memory changes. Click "Overwrite Saved" to replace it, or reload the page to load the saved workspace.'
      );
      return false;
    }

    restoreFailedRef.current = false;
    setRestoreFailed(false);

    if (!hasUserMutatedRef.current && hasSavedData) {
      const resolvedSavedFiles = savedFiles.length > 0 ? resolveFileDependencies(savedFiles) : [];
      invalidateTestSuite();
      latestStateRef.current = {
        files: resolvedSavedFiles,
        projectName: savedName,
        projectSource: savedSource,
      };
      setFiles(resolvedSavedFiles);
      setProjectName(savedName);
      setProjectSource(savedSource);
      if (resolvedSavedFiles.length > 0) {
        addActivity(
          'session',
          'Restored Saved Workspace',
          `Restored ${resolvedSavedFiles.length} file${resolvedSavedFiles.length === 1 ? '' : 's'} for "${savedName}" from IndexedDB.`
        );
      }
    }

    if (!hasUserMutatedRef.current || !hasSavedData) {
      if (!hasUnsavedChangesRef.current || !hasUserMutatedRef.current) {
        hasUnsavedChangesRef.current = false;
        setHasUnsavedChanges(false);
        setStorageStatus('ready');
        setStorageError(null);
      }
    }
    return true;
  }, [addActivity, invalidateTestSuite]);

  const retryRestoreWorkspace = useCallback(async () => {
    const result = await workspaceStorage.loadWorkspace();
    return applyRestoredResult(result);
  }, [applyRestoredResult]);

  const syncWorkspaceToStorage = useCallback(async ({ confirmOverwrite = false } = {}) => {
    await waitForRestore();
    if (restoreFailedRef.current && !confirmOverwrite) {
      const msg =
        'Previous saved workspace failed to restore. Retry restore first or confirm overwriting saved data.';
      setStorageError(msg);
      return { ok: false, requiresConfirmation: true, error: msg };
    }

    const snapshot = latestStateRef.current;
    const opRev = ++latestMutationRevRef.current;
    const res = await workspaceStorage.replaceWorkspace(snapshot);
    handleStorageResult(res, 'Full workspace sync', opRev, true);
    return res;
  }, [waitForRestore, handleStorageResult]);

  useEffect(() => {
    let cancelled = false;

    async function restoreSavedWorkspace() {
      const result = await workspaceStorage.loadWorkspace();
      if (cancelled) return;
      applyRestoredResult(result);
      setIsRestoringWorkspace(false);
    }

    const promise = restoreSavedWorkspace();
    restorePromiseRef.current = promise;
    return () => {
      cancelled = true;
    };
  }, [applyRestoredResult]);

  const updateProjectName = useCallback(async (newName) => {
    const trimmed = newName.trim();
    if (!trimmed) return;

    const current = await waitForRestore();
    if (trimmed === current.projectName) return;

    hasUserMutatedRef.current = true;
    const opRev = ++latestMutationRevRef.current;
    latestStateRef.current = { ...current, projectName: trimmed };
    setProjectName(trimmed);
    addActivity('rename', 'Project Renamed', `Project name updated to "${trimmed}"`);

    const res = await workspaceStorage.updateMetadata({
      projectName: trimmed,
      projectSource: current.projectSource,
    });
    handleStorageResult(res, 'Project rename', opRev, false);
  }, [waitForRestore, addActivity, handleStorageResult]);

  const importFiles = useCallback(async (fileList) => {
    const initialState = await waitForRestore();
    hasUserMutatedRef.current = true;

    const validFiles = [];
    const skippedFiles = [];
    const duplicatePaths = [];
    const existingPaths = new Set(initialState.files.map((f) => getFilePath(f)));
    const seenBatchPaths = new Set();

    for (let i = 0; i < fileList.length; i++) {
      const rawItem = fileList[i];
      const rawFile = rawItem?.file || rawItem;
      if (!rawFile) continue;

      const rawPath =
        rawItem?.path ||
        rawItem?.relativePath ||
        rawFile.path ||
        rawFile.relativePath ||
        rawFile.webkitRelativePath ||
        rawFile.name ||
        '';
      const filePath = getFilePath(rawPath) || rawFile.name || '';
      const fileName = getFileNameFromPath(filePath) || rawFile.name || filePath;

      if (!isSupportedFile(filePath)) {
        skippedFiles.push(filePath || rawFile.name || 'unknown');
        continue;
      }

      if (existingPaths.has(filePath) || seenBatchPaths.has(filePath)) {
        duplicatePaths.push(filePath);
        continue;
      }

      try {
        const content = await rawFile.text();
        const lines = content.split('\n');
        const astMetadata = extractAstMetadata(content, filePath);
        seenBatchPaths.add(filePath);
        validFiles.push({
          id: 'file-' + Date.now() + '-' + i + '-' + Math.random().toString(36).slice(2, 6),
          name: fileName,
          path: filePath,
          extension: getFileExtension(filePath),
          size: rawFile.size,
          lineCount: lines.length,
          content,
          lastModified: rawFile.lastModified || Date.now(),
          astMetadata,
        });
      } catch (err) {
        console.error(`Failed to read file ${filePath}:`, err);
        skippedFiles.push(filePath);
      }
    }

    if (validFiles.length > 0) {
      const postRead = latestStateRef.current;
      const wasEmpty = postRead.files.length === 0;
      const nextSource = wasEmpty ? { type: 'local' } : postRead.projectSource;
      const currentPaths = new Set(postRead.files.map((f) => getFilePath(f)));
      const filesToPersist = validFiles.filter((f) => !currentPaths.has(getFilePath(f)));

      const opRev = ++latestMutationRevRef.current;
      invalidateTestSuite();
      latestStateRef.current = {
        files: [...postRead.files, ...filesToPersist],
        projectName: postRead.projectName,
        projectSource: nextSource,
      };
      setFiles((prev) => {
        // Use normalized paths (file.path || file.name) for duplicate detection so files with
        // identical basenames in different directories are not incorrectly discarded.
        const existingPaths = new Set(prev.map((f) => f.path || f.name));
        const filteredNew = validFiles.filter((f) => !existingPaths.has(f.path || f.name));
        return resolveFileDependencies([...prev, ...filteredNew]);
      });
      if (wasEmpty) {
        setProjectSource(nextSource);
      }

      if (filesToPersist.length > 0 || wasEmpty) {
        const persistResult = await workspaceStorage.appendFiles(
          filesToPersist,
          wasEmpty ? { projectName: postRead.projectName, projectSource: nextSource } : null
        );
        handleStorageResult(persistResult, 'Imported files', opRev, false);
      }

      const details = [`Ingested: ${validFiles.map((f) => f.path || f.name).join(', ')}`];
      if (duplicatePaths.length > 0) {
        details.push(
          `${duplicatePaths.length} duplicate${duplicatePaths.length === 1 ? '' : 's'} skipped`
        );
      }
      if (skippedFiles.length > 0) {
        details.push(`${skippedFiles.length} unsupported skipped`);
      }

      addActivity(
        'import',
        `Imported ${validFiles.length} File${validFiles.length === 1 ? '' : 's'}`,
        details.join(' • ')
      );
    } else if (duplicatePaths.length > 0 || skippedFiles.length > 0) {
      const notes = [];
      if (duplicatePaths.length > 0) {
        notes.push(`Already in workspace: ${duplicatePaths.join(', ')}`);
      }
      if (skippedFiles.length > 0) {
        notes.push(`Unsupported or unreadable: ${skippedFiles.join(', ')}`);
      }
      addActivity(
        'import_warning',
        duplicatePaths.length > 0 && skippedFiles.length === 0 ? 'Duplicate Files Skipped' : 'Files Skipped',
        notes.join(' • ')
      );
    }

    return {
      addedCount: validFiles.length,
      duplicateCount: duplicatePaths.length,
      skippedCount: skippedFiles.length,
    };
  }, [waitForRestore, addActivity, handleStorageResult, invalidateTestSuite]);

  const loadSampleProject = useCallback(async () => {
    await waitForRestore();
    hasUserMutatedRef.current = true;

    const sampleFilesWithAst = resolveFileDependencies(
      SAMPLE_PROJECT_FILES.map((sample) => {
        const samplePath = getFilePath(sample);
        return {
          ...sample,
          path: samplePath,
          astMetadata: extractAstMetadata(sample.content, samplePath),
        };
      })
    );

    const sampleName = 'Forge Core Engine (Sample)';
    const sampleSource = { type: 'sample' };
    const opRev = ++latestMutationRevRef.current;

    latestStateRef.current = {
      files: sampleFilesWithAst,
      projectName: sampleName,
      projectSource: sampleSource,
    };

    resetSearchAndVectorState();
    setFiles(sampleFilesWithAst);
    setProjectName(sampleName);
    setProjectSource(sampleSource);
    setLastImportSummary(null);
    addActivity(
      'import',
      'Loaded Sample Project',
      `Loaded ${SAMPLE_PROJECT_FILES.length} reference files across TypeScript, JavaScript, Python, JSON, and Markdown.`
    );

    const res = await workspaceStorage.replaceWorkspace({
      files: sampleFilesWithAst,
      projectName: sampleName,
      projectSource: sampleSource,
    });
    handleStorageResult(res, 'Sample project', opRev, true);
  },
  [waitForRestore, resetSearchAndVectorState, addActivity, handleStorageResult]
);

const removeFile = useCallback(async (fileId) => {
  const current = await waitForRestore();
  const target = current.files.find((f) => f.id === fileId);
  if (!target) return;

  hasUserMutatedRef.current = true;
  const opRev = ++latestMutationRevRef.current;
  const remainingFiles = current.files.filter((f) => f.id !== fileId);
  const resolvedRemainingFiles = resolveFileDependencies(remainingFiles);

  latestStateRef.current = {
    ...current,
    files: resolvedRemainingFiles,
  };

  getVectorIndex().removeFile(fileId);
  invalidateTestSuite();
  setFiles(resolvedRemainingFiles);

  addActivity(
    'remove',
    'File Removed',
    `Removed ${target.path || target.name} from current workspace.`
  );

    if (selectedFile?.id === fileId) {
      setSelectedFile(null);
    }

    // Refresh search results if active
    if (searchResults) {
      setSearchResults((prev) => (prev ? prev.filter((r) => r.fileId !== fileId) : null));
    }

    const res = await workspaceStorage.removeFile(fileId);
    handleStorageResult(res, 'File removal', opRev, false);
  }, [waitForRestore, getVectorIndex, addActivity, selectedFile, searchResults, handleStorageResult, invalidateTestSuite]);

  const clearAllFiles = useCallback(async () => {
    const current = await waitForRestore();
    hasUserMutatedRef.current = true;
    const count = current.files.length;
    const opRev = ++latestMutationRevRef.current;

    latestStateRef.current = {
      files: [],
      projectName: current.projectName,
      projectSource: { type: 'local' },
    };
    setFiles([]);
    setSelectedFile(null);
    resetSearchAndVectorState();
    setProjectSource({ type: 'local' });
    setLastImportSummary(null);
    addActivity('clear', 'Workspace Cleared', `Cleared all ${count} files from the active session.`);

    // Preserve current projectName when clearing files
    const res = await workspaceStorage.clearWorkspace({
      projectName: current.projectName,
      projectSource: { type: 'local' },
    });
    handleStorageResult(res, 'Workspace clear', opRev, true);
  }, [waitForRestore, resetSearchAndVectorState, addActivity, handleStorageResult]);

  const searchArtifacts = useMemo(() => {
    const chunks = chunkWorkspaceFiles(files);
    const bm25Index = createBm25Index(chunks);
    return { chunks, bm25Index };
  }, [files]);

  // Automatically restore cached vectors and index new/modified chunks when workspace files change
  useEffect(() => {
    if (isRestoringWorkspace) return;

    let cancelled = false;
    const runEpoch = workspaceEpochRef.current;
    const { chunks } = searchArtifacts;
    const vi = getVectorIndex();

    if (files.length === 0 || chunks.length === 0) {
      vi.indexFiles([], { chunks: [] }).then(() => {
        if (cancelled || runEpoch !== workspaceEpochRef.current) return;
        const s = vi.getStatus();
        setEmbeddingStatus({
          status: s.status === 'unavailable' ? 'unavailable' : 'idle',
          progress: { phase: '', completed: 0, total: 0, modelProgress: null },
          indexedChunkCount: 0,
          totalChunkCount: 0,
          error: s.error || null,
          modelId: s.modelId || EMBEDDING_MODEL_ID,
        });
      });
      return () => {
        cancelled = true;
      };
    }

    vi.indexFiles(files, {
      chunks,
      onProgress: (prog) => {
        if (cancelled || runEpoch !== workspaceEpochRef.current) return;
        setEmbeddingStatus((prev) => ({
          ...prev,
          status: prog.phase === 'indexing' ? 'indexing' : 'loading_model',
          progress: {
            phase: prog.phase,
            completed: prog.completed || 0,
            total: prog.total || chunks.length,
            modelProgress:
              typeof prog.info?.progress === 'number'
                ? Math.round(prog.info.progress)
                : prog.phase === 'indexing'
                  ? 100
                  : prev.progress.modelProgress,
          },
          totalChunkCount: chunks.length,
          error: null,
        }));
      },
    }).then((res) => {
      if (cancelled || runEpoch !== workspaceEpochRef.current || res?.cancelled) return;
      const s = vi.getStatus();
      setEmbeddingStatus({
        status: s.status,
        progress: {
          phase: s.status,
          completed: s.status === 'ready' ? chunks.length : 0,
          total: chunks.length,
          modelProgress: s.status === 'ready' ? 100 : null,
        },
        indexedChunkCount: s.indexedChunkCount,
        totalChunkCount: chunks.length,
        error: res?.error || s.error || null,
        modelId: s.modelId || EMBEDDING_MODEL_ID,
      });
    });

    return () => {
      cancelled = true;
    };
  }, [files, searchArtifacts, isRestoringWorkspace, getVectorIndex]);

  const executeSearch = useCallback(
    async (query, options = {}) => {
      const raw = typeof query === 'string' ? query.trim() : '';
      const searchSeq = ++searchRequestSeqRef.current;
      const epochAtStart = workspaceEpochRef.current;
      setSearchQuery(raw);

      if (!raw) {
        setSearchResults(null);
        setIsSearching(false);
        setLastSearchMeta(null);
        return null;
      }

      if (files.length === 0) {
        setSearchResults([]);
        setIsSearching(false);
        setLastSearchMeta({
          query: raw,
          modeUsed: 'keyword',
          semanticUsed: false,
          totalMatchedChunks: 0,
          grandTotalMatches: 0,
        });
        return [];
      }

      const { chunks, bm25Index } = searchArtifacts;
      const requestedMode = options.mode || searchMode || 'hybrid';
      const vi = getVectorIndex();
      const viState = vi.getStatus();
      const vectorMap = vi.getVectorMap();
      const canTrySemantic =
        requestedMode !== 'keyword' &&
        vectorMap.size > 0 &&
        viState.status !== 'unavailable';

      // Immediate lexical baseline (BM25 + AST) whenever keyword matching is included
      if (requestedMode !== 'semantic') {
        const lexicalRes = performHybridSearch(files, raw, {
          mode: requestedMode,
          chunks,
          bm25Index,
          queryVector: null,
          vectorMap: null,
        });
        setSearchResults(lexicalRes.results);
        setLastSearchMeta({
          query: raw,
          modeUsed: canTrySemantic ? 'hybrid_pending' : lexicalRes.modeUsed,
          semanticUsed: false,
          totalMatchedChunks: lexicalRes.totalMatchedChunks,
          grandTotalMatches: lexicalRes.grandTotalMatches,
        });

        if (!canTrySemantic) {
          setIsSearching(false);
          addActivity(
            'search',
            `Searched "${raw}"`,
            lexicalRes.results.length > 0
              ? `Found ${lexicalRes.grandTotalMatches} match${lexicalRes.grandTotalMatches === 1 ? '' : 'es'} across ${lexicalRes.results.length} file${lexicalRes.results.length === 1 ? '' : 's'} (BM25 + AST).`
              : `No matches found across ${files.length} loaded files.`
          );
          return lexicalRes.results;
        }
      }

      // If semantic-only is requested while vectors are unavailable, fall back to BM25 + AST
      if (!canTrySemantic) {
        const fallbackRes = performHybridSearch(files, raw, {
          mode: 'hybrid',
          chunks,
          bm25Index,
          queryVector: null,
          vectorMap: null,
        });
        setSearchResults(fallbackRes.results);
        setIsSearching(false);
        setLastSearchMeta({
          query: raw,
          modeUsed: 'lexical_fallback',
          semanticUsed: false,
          totalMatchedChunks: fallbackRes.totalMatchedChunks,
          grandTotalMatches: fallbackRes.grandTotalMatches,
        });
        addActivity(
          'search',
          `Searched "${raw}"`,
          fallbackRes.results.length > 0
            ? `Found ${fallbackRes.grandTotalMatches} match${fallbackRes.grandTotalMatches === 1 ? '' : 'es'} across ${fallbackRes.results.length} file${fallbackRes.results.length === 1 ? '' : 's'} (lexical fallback).`
            : `No matches found across ${files.length} loaded files.`
        );
        return fallbackRes.results;
      }

      setIsSearching(true);
      let queryVector = null;
      try {
        queryVector = await vi.embedQuery(raw);
      } catch {
        queryVector = null;
      }

      if (searchSeq !== searchRequestSeqRef.current || epochAtStart !== workspaceEpochRef.current) {
        return null;
      }

      const semanticAvailable = Boolean(queryVector && vectorMap.size > 0);
      const effectiveMode =
        requestedMode === 'semantic' && !semanticAvailable ? 'hybrid' : requestedMode;

      const finalRes = performHybridSearch(files, raw, {
        mode: effectiveMode,
        chunks,
        bm25Index,
        queryVector: semanticAvailable ? queryVector : null,
        vectorMap: semanticAvailable ? vectorMap : null,
      });

      setSearchResults(finalRes.results);
      setIsSearching(false);
      setLastSearchMeta({
        query: raw,
        modeUsed:
          requestedMode === 'semantic' && !semanticAvailable
            ? 'lexical_fallback'
            : finalRes.modeUsed,
        semanticUsed: semanticAvailable,
        totalMatchedChunks: finalRes.totalMatchedChunks,
        grandTotalMatches: finalRes.grandTotalMatches,
      });

      addActivity(
        'search',
        `Searched "${raw}"`,
        finalRes.results.length > 0
          ? `Found ${finalRes.grandTotalMatches} match${finalRes.grandTotalMatches === 1 ? '' : 'es'} across ${finalRes.results.length} file${finalRes.results.length === 1 ? '' : 's'}${semanticAvailable ? ` (${effectiveMode})` : ' (lexical fallback)'}.`
          : `No matches found across ${files.length} loaded files.`
      );
      return finalRes.results;
    },
    [files, searchArtifacts, searchMode, getVectorIndex, addActivity]
  );

  const clearActivityLog = useCallback(() => {
    setActivityLog([
      {
        id: 'init-cleared',
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
        type: 'session',
        title: 'Activity Log Reset',
        detail: 'Session events cleared by user.',
      },
    ]);
  }, []);

  const openPlaceholder = useCallback((featureName, targetMilestone = 'Milestone 2') => {
    setPlaceholderModal({
      isOpen: true,
      featureName,
      targetMilestone,
    });
  }, []);

  const closePlaceholder = useCallback(() => {
    setPlaceholderModal(null);
  }, []);

  const cancelGitHubImport = useCallback(() => {
    if (githubAbortControllerRef.current) {
      const activeController = githubAbortControllerRef.current;
      githubAbortControllerRef.current = null;
      activeController.abort();
    }
    setGithubImportState(INITIAL_GITHUB_IMPORT_STATE);
  }, []);

  const openGitHubModal = useCallback(() => {
    setGithubImportState((prev) =>
      prev.status === 'fetching' || prev.status === 'parsing' ? prev : INITIAL_GITHUB_IMPORT_STATE
    );
    setIsGitHubModalOpen(true);
  }, []);

  const closeGitHubModal = useCallback(() => {
    cancelGitHubImport();
    setIsGitHubModalOpen(false);
  }, [cancelGitHubImport]);

  const dismissImportSummary = useCallback(() => {
    setLastImportSummary(null);
  }, []);

  const importFromGitHub = useCallback(async ({ url, branch = '', replaceWorkspace = true }) => {
    if (githubAbortControllerRef.current) {
      return { success: false, cancelled: false };
    }

    const controller = new AbortController();
    githubAbortControllerRef.current = controller;
    const { signal } = controller;
    const isActiveRun = () => githubAbortControllerRef.current === controller && !signal.aborted;

    setGithubImportState({
      status: 'fetching',
      progress: { phase: 'metadata', completed: 0, total: 0, currentPath: '' },
      error: null,
    });

    try {
      await waitForRestore();
      if (!isActiveRun()) {
        throw new DOMException('GitHub import cancelled.', 'AbortError');
      }

      // Snapshot mutation revision after restoration completes to detect conflicting edits during import
      const baseMutationRev = latestMutationRevRef.current;

      const repoResult = await fetchGitHubRepository({
        url,
        branch,
        signal,
        onProgress: (progress) => {
          if (isActiveRun()) {
            setGithubImportState((prev) => ({ ...prev, status: 'fetching', progress }));
          }
        },
      });

      if (!isActiveRun()) {
        throw new DOMException('GitHub import cancelled.', 'AbortError');
      }

      const { owner, repo, branch: resolvedBranch, commitSha, repoUrl, files: downloaded, stats } = repoResult;
      if (!downloaded || downloaded.length === 0) {
        throw new Error(`No source files could be downloaded from "${owner}/${repo}".`);
      }

      // When merging, check post-restore workspace files
      const preParseState = latestStateRef.current;
      const existingPaths = replaceWorkspace
        ? new Set()
        : new Set(preParseState.files.map((f) => getFilePath(f)));
      const seenBatchPaths = new Set();
      const toParse = [];
      let duplicateCount = 0;

      for (const item of downloaded) {
        const filePath = getFilePath(item.path || item.name);
        if (!replaceWorkspace && existingPaths.has(filePath)) {
          duplicateCount++;
          continue;
        }
        if (seenBatchPaths.has(filePath)) {
          duplicateCount++;
          continue;
        }
        seenBatchPaths.add(filePath);
        toParse.push({ ...item, path: filePath });
      }

      // Cooperative yielding AST parsing staged into a local array (never touching workspace until complete)
      const stagedFiles = [];
      const totalToParse = toParse.length;
      setGithubImportState({
        status: 'parsing',
        progress: { phase: 'parsing', completed: 0, total: totalToParse, currentPath: '' },
        error: null,
      });

      const now = Date.now();
      for (let i = 0; i < totalToParse; i++) {
        if (!isActiveRun()) {
          throw new DOMException('GitHub import cancelled.', 'AbortError');
        }
        const item = toParse[i];
        const lines = item.content.split('\n');
        const astMetadata = extractAstMetadata(item.content, item.path);
        stagedFiles.push({
          id: `gh-${now}-${i}-${Math.random().toString(36).slice(2, 6)}`,
          name: item.name,
          path: item.path,
          extension: item.extension || getFileExtension(item.path),
          size: item.size,
          lineCount: lines.length,
          content: item.content,
          lastModified: now,
          astMetadata,
        });

        if ((i + 1) % 15 === 0 || i + 1 === totalToParse) {
          if (!isActiveRun()) {
            throw new DOMException('GitHub import cancelled.', 'AbortError');
          }
          setGithubImportState({
            status: 'parsing',
            progress: { phase: 'parsing', completed: i + 1, total: totalToParse, currentPath: item.path },
            error: null,
          });
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
      }

      if (!isActiveRun()) {
        throw new DOMException('GitHub import cancelled.', 'AbortError');
      }

      // Prevent GitHub Replace from overwriting workspace changes made while downloading/parsing
      if (replaceWorkspace && latestMutationRevRef.current !== baseMutationRev) {
        const conflictMsg =
          'Workspace was modified while the GitHub import was running. Your current changes were preserved—please retry the import.';
        addActivity('import_warning', 'GitHub Replace Cancelled (Workspace Changed)', conflictMsg);
        throw new Error(conflictMsg);
      }

      // Atomic commit after download + parsing succeed
      hasUserMutatedRef.current = true;
      const commitBaseState = latestStateRef.current;
      const wasEmpty = commitBaseState.files.length === 0;
      const nextName = `${owner}/${repo}`;
      const nextSource = { type: 'github', owner, repo, branch: resolvedBranch, commitSha, repoUrl };

         if (replaceWorkspace) {
      const opRev = ++latestMutationRevRef.current;
      const resolvedFiles = resolveFileDependencies(stagedFiles);

      resetSearchAndVectorState();
      latestStateRef.current = {
        files: resolvedFiles,
        projectName: nextName,
        projectSource: nextSource,
      };

      setFiles(resolvedFiles);
      setProjectName(nextName);
      setProjectSource(nextSource);
      setSelectedFile(null);

      const persistResult = await workspaceStorage.replaceWorkspace({
        files: resolvedFiles,
        projectName: nextName,
        projectSource: nextSource,
      });

      handleStorageResult(
        persistResult,
        'GitHub repository import',
        opRev,
        true
      );
    } else if (stagedFiles.length > 0) {
        const currentPaths = new Set(commitBaseState.files.map((f) => getFilePath(f)));
        const filesToPersist = stagedFiles.filter((f) => !currentPaths.has(getFilePath(f)));
        duplicateCount += stagedFiles.length - filesToPersist.length;

        if (filesToPersist.length > 0 || wasEmpty) {
               const opRev = ++latestMutationRevRef.current;
          invalidateTestSuite();

          const nextFiles = resolveFileDependencies([
            ...commitBaseState.files,
            ...filesToPersist,
          ]);

          latestStateRef.current = {
            files: nextFiles,
            projectName: wasEmpty ? nextName : commitBaseState.projectName,
            projectSource: wasEmpty ? nextSource : commitBaseState.projectSource,
          };

          setFiles((prev) => {
            const prevPaths = new Set(prev.map((f) => getFilePath(f)));
            const uniqueStaged = stagedFiles.filter(
              (f) => !prevPaths.has(getFilePath(f))
            );
            return resolveFileDependencies([...prev, ...uniqueStaged]);
          });
          if (wasEmpty) {
            setProjectName(nextName);
            setProjectSource(nextSource);
          }

          const persistResult = await workspaceStorage.appendFiles(
            filesToPersist,
            wasEmpty ? { projectName: nextName, projectSource: nextSource } : null
          );
          handleStorageResult(persistResult, 'Merged GitHub files', opRev, false);
        }
      }

      const summary = {
        repoLabel: `${owner}/${repo}`,
        branch: resolvedBranch,
        replaceWorkspace,
        addedCount: stagedFiles.length,
        duplicateCount,
        stats,
      };
      setLastImportSummary(summary);

      const detailParts = [
        `${replaceWorkspace ? 'Loaded' : 'Merged'} ${stagedFiles.length} file${stagedFiles.length === 1 ? '' : 's'} from ${owner}/${repo} (${resolvedBranch})`,
      ];
      if (duplicateCount > 0) {
        detailParts.push(`${duplicateCount} existing duplicate path${duplicateCount === 1 ? '' : 's'} preserved`);
      }
      if (stats.failedCount > 0) {
        detailParts.push(`${stats.failedCount} download${stats.failedCount === 1 ? '' : 's'} failed`);
      }
      if (stats.oversizedCount > 0) {
        detailParts.push(`${stats.oversizedCount} oversized skipped`);
      }
      if (stats.cappedCount > 0) {
        detailParts.push(`${stats.cappedCount} skipped by repo cap`);
      }
      if (stats.truncated) {
        detailParts.push('Git tree truncated by GitHub');
      }

      addActivity(
        stagedFiles.length > 0 ? 'import' : 'import_warning',
        stagedFiles.length > 0 ? `Imported GitHub Repo ${owner}/${repo}` : `Merged GitHub Repo ${owner}/${repo} (No New Files)`,
        detailParts.join(' • ')
      );

      githubAbortControllerRef.current = null;
      setGithubImportState(INITIAL_GITHUB_IMPORT_STATE);
      setIsGitHubModalOpen(false);
      return { success: true, summary };
    } catch (err) {
      const stillCurrent = githubAbortControllerRef.current === controller;
      if (stillCurrent) {
        githubAbortControllerRef.current = null;
      }

      if (err?.name === 'AbortError' || signal.aborted || !stillCurrent) {
        if (stillCurrent) {
          setGithubImportState(INITIAL_GITHUB_IMPORT_STATE);
        }
        return { success: false, cancelled: true };
      }

      setGithubImportState({
        status: 'error',
        progress: { phase: '', completed: 0, total: 0, currentPath: '' },
        error: err?.message || 'Failed to import GitHub repository.',
      });
      return { success: false, error: err?.message };
    }
  }, [waitForRestore, resetSearchAndVectorState, addActivity, handleStorageResult, invalidateTestSuite]);

  const structuralMetrics = useMemo(() => {
    return calculateStructuralMetrics(files);
  }, [files]);

  const architectureModel = useMemo(() => {
    return analyzeCodebaseArchitecture(files, { projectName });
  }, [files, projectName]);

  const interviewPrep = useMemo(() => {
    return generateInterviewQuestions(files, architectureModel, { projectName });
  }, [files, architectureModel, projectName]);

  const refreshAssistantHealth = useCallback(async () => {
    const status = await checkAssistantHealth();
    setAssistantBackendStatus({ checked: true, ...status });
    return status;
  }, []);

  const dismissAssistantError = useCallback(() => {
    setAssistantError(null);
  }, []);

  const cancelAssistantRequest = useCallback(() => {
    assistantRequestSeqRef.current += 1;
    if (assistantAbortControllerRef.current) {
      assistantAbortControllerRef.current.abort();
      assistantAbortControllerRef.current = null;
    }
    setIsAssistantLoading(false);
  }, []);

  const clearAssistantConversation = useCallback(() => {
    cancelAssistantRequest();
    setAssistantMessages([]);
    setAssistantError(null);
  }, [cancelAssistantRequest]);

  const openFileAtLine = useCallback(
    (fileOrId, lineRange = null) => {
      if (!fileOrId) return;
      let target = null;
      if (typeof fileOrId === 'object' && fileOrId.content !== undefined) {
        target = fileOrId;
      } else {
        const lookup = typeof fileOrId === 'string' ? fileOrId : fileOrId.fileId || fileOrId.filePath;
        target =
          files.find((f) => f.id === lookup) ||
          files.find((f) => getFilePath(f) === lookup) ||
          files.find((f) => f.name === lookup) ||
          null;
      }
      if (!target) return;
      setSelectedFile(target);
      setSelectedLineRange(
        lineRange && Number.isInteger(lineRange.startLine)
          ? {
              startLine: lineRange.startLine,
              endLine: lineRange.endLine || lineRange.startLine,
            }
          : null
      );
    },
    [files]
  );

  const askAssistant = useCallback(
    async (rawQuestion) => {
      const question = typeof rawQuestion === 'string' ? rawQuestion.trim() : '';
      if (!question) return null;

      if (files.length === 0) {
        setAssistantError({
          code: 'EMPTY_WORKSPACE',
          message: 'Load a sample project, import local files, or connect a GitHub repository before asking the AI Assistant.',
        });
        return null;
      }

      if (assistantAbortControllerRef.current) {
        assistantAbortControllerRef.current.abort();
      }
      const controller = new AbortController();
      assistantAbortControllerRef.current = controller;

      const reqSeq = ++assistantRequestSeqRef.current;
      const epochAtStart = workspaceEpochRef.current;
      const timestamp = new Date().toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
      });

      const priorHistory = assistantMessagesRef.current
        .filter((m) => m.role === 'user' || m.role === 'assistant')
        .slice(-6)
        .map((m) => ({ role: m.role, content: m.content }));

      const userMessage = {
        id: `msg-user-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        role: 'user',
        content: question,
        timestamp,
      };

      setAssistantMessages((prev) => [...prev, userMessage]);
      setIsAssistantLoading(true);
      setAssistantError(null);

      try {
        const ask = async ({ forceSync = false } = {}) => {
          if (forceSync || syncedWorkspaceRef.current.files !== files) {
            const { workspaceId } = await syncWorkspace({
              files,
              projectName,
              signal: controller.signal,
            });
            syncedWorkspaceRef.current = { files, workspaceId };
          }
          return requestAssistantAnswer({
            question,
            workspaceId: syncedWorkspaceRef.current.workspaceId,
            conversationHistory: priorHistory,
            signal: controller.signal,
          });
        };

        let response;
        try {
          response = await ask();
        } catch (err) {
          // The server restarted or dropped this workspace: send it again, once
          if (err?.code !== 'WORKSPACE_NOT_INDEXED') throw err;
          response = await ask({ forceSync: true });
        }

        if (
          reqSeq !== assistantRequestSeqRef.current ||
          epochAtStart !== workspaceEpochRef.current ||
          controller.signal.aborted
        ) {
          return null;
        }

        const assistantMessage = {
          id: `msg-ai-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          role: 'assistant',
          content: response.answer,
          timestamp: new Date().toLocaleTimeString([], {
            hour: '2-digit',
            minute: '2-digit',
          }),
          sources: response.sources,
          citationsUsed: response.citationsUsed,
          invalidCitations: response.invalidCitations,
          uncited: response.uncited,
          abstained: response.abstained,
          truncated: response.truncated,
          semanticUsed: response.retrieval.semanticUsed,
          reranked: response.retrieval.reranked,
          model: response.model,
          usage: response.usage,
        };

        setAssistantMessages((prev) => [...prev, assistantMessage]);
        setAssistantBackendStatus((prev) => ({
          ...prev,
          checked: true,
          reachable: true,
          geminiConfigured: true,
          model: response.model || prev.model,
          error: null,
        }));
        setIsAssistantLoading(false);
        if (assistantAbortControllerRef.current === controller) {
          assistantAbortControllerRef.current = null;
        }

        addActivity(
          'search',
          'Asked AI Assistant',
          `${response.abstained ? 'Declined to answer' : 'Answered'} "${question.slice(0, 70)}${question.length > 70 ? '...' : ''}" using ${response.sources.length} retrieved code chunk${response.sources.length === 1 ? '' : 's'} (${response.retrieval.semanticUsed ? 'Hybrid' : 'Lexical Fallback'}).`
        );

        return assistantMessage;
      } catch (err) {
        if (assistantAbortControllerRef.current === controller) {
          assistantAbortControllerRef.current = null;
        }
        if (
          err?.name === 'AbortError' ||
          reqSeq !== assistantRequestSeqRef.current ||
          epochAtStart !== workspaceEpochRef.current
        ) {
          return null;
        }

        const errorCode = err?.code || 'REQUEST_FAILED';
        const errorMessage = err?.message || 'Failed to generate AI Assistant response.';
        setAssistantError({ code: errorCode, message: errorMessage });
        if (errorCode === 'MISSING_API_KEY') {
          setAssistantBackendStatus((prev) => ({
            ...prev,
            checked: true,
            reachable: true,
            geminiConfigured: false,
            error: errorMessage,
          }));
        } else if (errorCode === 'BACKEND_UNREACHABLE') {
          setAssistantBackendStatus((prev) => ({
            ...prev,
            checked: true,
            reachable: false,
            error: errorMessage,
          }));
        }
        setIsAssistantLoading(false);
        return null;
      }
    },
    [files, projectName, addActivity]
  );

  const clearTestSuite = useCallback(() => {
    invalidateTestSuite();
  }, [invalidateTestSuite]);

  const dismissTestGenerationError = useCallback(() => {
    setTestGenerationError(null);
  }, []);

  const setTargetReviewStatus = useCallback(
    (targetId, status, reviewNote = '') => {
      if (!targetId || !status) return;
      setTestReviewState((prev) => ({
        ...prev,
        [targetId]: {
          ...(prev[targetId] || {}),
          status,
          reviewNote: typeof reviewNote === 'string' ? reviewNote : prev[targetId]?.reviewNote || '',
        },
      }));
      if (status === 'approved') {
        addActivity('session', 'Approved Test Draft', `Reviewed and approved test suite draft (${targetId}).`);
      }
    },
    [addActivity]
  );

  const updateTargetDraftCode = useCallback((targetId, framework, code) => {
    if (!targetId || !framework || typeof code !== 'string') return;
    setTestReviewState((prev) => {
      const existing = prev[targetId] || {};
      return {
        ...prev,
        [targetId]: {
          ...existing,
          status: 'pending_review',
          editedDrafts: {
            ...(existing.editedDrafts || {}),
            [framework]: code,
          },
        },
      };
    });
  }, []);

  const resetTargetDraft = useCallback((targetId, framework = null) => {
    if (!targetId) return;
    setTestReviewState((prev) => {
      const existing = prev[targetId];
      if (!existing) return prev;
      if (!framework) {
        const next = { ...prev };
        delete next[targetId];
        return next;
      }
      const nextEdited = { ...(existing.editedDrafts || {}) };
      delete nextEdited[framework];
      return {
        ...prev,
        [targetId]: {
          ...existing,
          status: 'pending_review',
          editedDrafts: nextEdited,
        },
      };
    });
  }, []);

  const generateProjectTests = useCallback(
    async (options = {}) => {
      if (!Array.isArray(files) || files.length === 0) {
        invalidateTestSuite();
        setTestGenerationError({
          code: 'EMPTY_WORKSPACE',
          message: 'Load a sample project, import local files, or connect a GitHub repository before generating test cases.',
        });
        return null;
      }

      const seq = ++testGenerationSeqRef.current;
      const epochAtStart = workspaceEpochRef.current;
      const fileSignature = files.map((f) => `${f.id}:${f.path || f.name}`).join('|');

      setIsGeneratingTests(true);
      setTestGenerationError(null);

      try {
        // Yield a microtask so UI can reflect loading state and concurrent workspace mutations can cancel stale runs
        await Promise.resolve();

        if (seq !== testGenerationSeqRef.current || epochAtStart !== workspaceEpochRef.current) {
          return null;
        }

        const plan = generateTestSuitePlan(files, architectureModel, {
          projectName,
          ...options,
        });

        if (seq !== testGenerationSeqRef.current || epochAtStart !== workspaceEpochRef.current) {
          return null;
        }

        setTestSuiteResult({
          plan,
          projectName,
          projectSource,
          workspaceEpoch: epochAtStart,
          fileSignature,
          generatedAt: new Date().toISOString(),
        });
        setTestReviewState({});

        addActivity(
          'session',
          'Generated Draft Test Cases',
          `Prepared ${plan.summary.totalScenarios} draft test scenarios across ${plan.summary.totalTargets} target(s) in "${projectName}" (awaiting review).`
        );

        return plan;
      } catch (err) {
        if (seq === testGenerationSeqRef.current && epochAtStart === workspaceEpochRef.current) {
          setTestGenerationError({
            code: 'GENERATION_FAILED',
            message: err?.message || 'Failed to generate draft test cases.',
          });
        }
        return null;
      } finally {
        if (seq === testGenerationSeqRef.current) {
          setIsGeneratingTests(false);
        }
      }
    },
    [files, architectureModel, projectName, projectSource, invalidateTestSuite, addActivity]
  );

  const dismissCodeReviewError = useCallback(() => {
    setCodeReviewError(null);
  }, []);

  const cancelCodeReview = useCallback(() => {
    reviewRequestSeqRef.current += 1;
    if (reviewAbortControllerRef.current) {
      reviewAbortControllerRef.current.abort();
      reviewAbortControllerRef.current = null;
    }
    setIsReviewingCode(false);
    setCodeReviewProgress(null);
  }, []);

  const clearCodeReview = useCallback(() => {
    cancelCodeReview();
    setCodeReviewResult(null);
    setCodeReviewError(null);
  }, [cancelCodeReview]);

  const runFileCodeReview = useCallback(
    async (fileId, scope = null) => {
      const targetFile = files.find((f) => f.id === fileId) || null;
      const validation = validateReviewableFile(targetFile);
      if (!validation.eligible) {
        setCodeReviewError({ code: 'INVALID_FILE', message: validation.reason });
        return null;
      }

      if (reviewAbortControllerRef.current) {
        reviewAbortControllerRef.current.abort();
      }
      const controller = new AbortController();
      reviewAbortControllerRef.current = controller;

      const reqSeq = ++reviewRequestSeqRef.current;
      const epochAtStart = workspaceEpochRef.current;
      const targetPath = getFilePath(targetFile) || targetFile.name;

      setIsReviewingCode(true);
      setCodeReviewError(null);
      setCodeReviewProgress({
        phase: 'gathering_context',
        completedBatches: 0,
        totalBatches: 1,
        currentLabel: `Gathering supporting context for ${targetPath}...`,
      });

      try {
        const supportingChunks = await gatherSupportingContext({
          targetFile,
          files,
          chunks: searchArtifacts.chunks,
          bm25Index: searchArtifacts.bm25Index,
          vectorIndex: getVectorIndex(),
        });

        if (
          reqSeq !== reviewRequestSeqRef.current ||
          epochAtStart !== workspaceEpochRef.current ||
          controller.signal.aborted
        ) {
          return null;
        }

        setCodeReviewProgress({
          phase: 'reviewing',
          completedBatches: 0,
          totalBatches: 1,
          currentLabel: scope?.symbolName
            ? `Analyzing ${scope.symbolType} ${scope.symbolName} in ${targetPath}...`
            : `Analyzing ${targetPath} with Gemini...`,
        });

        const data = await requestFileReview({
          file: targetFile,
          scope,
          supportingChunks,
          projectName,
          signal: controller.signal,
        });

        if (
          reqSeq !== reviewRequestSeqRef.current ||
          epochAtStart !== workspaceEpochRef.current ||
          controller.signal.aborted
        ) {
          return null;
        }

        const reviewRecord = {
          mode: 'file',
          targetFileId: targetFile.id,
          targetFile: data.targetFile || targetPath,
          scope: data.scope || null,
          reviewedRange: data.reviewedRange || null,
          truncated: Boolean(data.truncated),
          supportingContextCount: supportingChunks.length,
          summary: data.summary,
          findings: data.findings || [],
          totalFindings: data.totalFindings || 0,
          severityBreakdown: data.severityBreakdown,
          model: data.model,
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        };

        setCodeReviewResult(reviewRecord);
        setIsReviewingCode(false);
        setCodeReviewProgress(null);
        setAssistantBackendStatus((prev) => ({
          ...prev,
          checked: true,
          reachable: true,
          geminiConfigured: true,
          model: data.model || prev.model,
          error: null,
        }));
        if (reviewAbortControllerRef.current === controller) {
          reviewAbortControllerRef.current = null;
        }

        addActivity(
          'search',
          `AI Code Review: ${targetFile.name}`,
          `Found ${reviewRecord.totalFindings} issue${reviewRecord.totalFindings === 1 ? '' : 's'} in ${targetPath}${scope?.symbolName ? ` (${scope.symbolName})` : ''}.`
        );

        return reviewRecord;
      } catch (err) {
        if (reviewAbortControllerRef.current === controller) {
          reviewAbortControllerRef.current = null;
        }
        if (
          err?.name === 'AbortError' ||
          reqSeq !== reviewRequestSeqRef.current ||
          epochAtStart !== workspaceEpochRef.current
        ) {
          return null;
        }

        const errorCode = err?.code || 'REVIEW_FAILED';
        const errorMessage = err?.message || 'Failed to complete AI Code Review.';
        setCodeReviewError({ code: errorCode, message: errorMessage });
        if (errorCode === 'MISSING_API_KEY') {
          setAssistantBackendStatus((prev) => ({
            ...prev,
            checked: true,
            reachable: true,
            geminiConfigured: false,
            error: errorMessage,
          }));
        } else if (errorCode === 'BACKEND_UNREACHABLE') {
          setAssistantBackendStatus((prev) => ({
            ...prev,
            checked: true,
            reachable: false,
            error: errorMessage,
          }));
        }
        setIsReviewingCode(false);
        setCodeReviewProgress(null);
        return null;
      }
    },
    [files, searchArtifacts, projectName, getVectorIndex, addActivity]
  );

  const runProjectCodeReview = useCallback(async () => {
    const { prioritizedFiles, batches, skippedCount } = buildProjectReviewBatches(files);
    if (batches.length === 0) {
      setCodeReviewError({
        code: 'NO_REVIEWABLE_FILES',
        message: 'No non-empty source code files are available to review in this workspace.',
      });
      return null;
    }

    if (reviewAbortControllerRef.current) {
      reviewAbortControllerRef.current.abort();
    }
    const controller = new AbortController();
    reviewAbortControllerRef.current = controller;

    const reqSeq = ++reviewRequestSeqRef.current;
    const epochAtStart = workspaceEpochRef.current;

    setIsReviewingCode(true);
    setCodeReviewError(null);
    const batchResults = [];

    try {
      for (let i = 0; i < batches.length; i++) {
        if (
          reqSeq !== reviewRequestSeqRef.current ||
          epochAtStart !== workspaceEpochRef.current ||
          controller.signal.aborted
        ) {
          return null;
        }

        const batch = batches[i];
        const batchLabels = batch.map((f) => f.name).join(', ');
        setCodeReviewProgress({
          phase: 'reviewing_batch',
          completedBatches: i,
          totalBatches: batches.length,
          currentLabel: `Reviewing batch ${i + 1} of ${batches.length}: ${batchLabels}`,
        });

        const data = await requestProjectBatchReview({
          files: batch,
          projectName,
          signal: controller.signal,
        });

        batchResults.push(data);
      }

      if (
        reqSeq !== reviewRequestSeqRef.current ||
        epochAtStart !== workspaceEpochRef.current ||
        controller.signal.aborted
      ) {
        return null;
      }

      const aggregated = aggregateProjectReviewResults(batchResults, {
        reviewedFileCount: prioritizedFiles.length,
        skippedCount,
      });

      setCodeReviewResult(aggregated);
      setIsReviewingCode(false);
      setCodeReviewProgress(null);
      if (reviewAbortControllerRef.current === controller) {
        reviewAbortControllerRef.current = null;
      }

      addActivity(
        'search',
        `Full-Project AI Code Review`,
        `Reviewed ${aggregated.reviewedFiles.length} files across ${batches.length} batch${batches.length === 1 ? '' : 'es'} — ${aggregated.totalFindings} finding${aggregated.totalFindings === 1 ? '' : 's'}.`
      );

      return aggregated;
    } catch (err) {
      if (reviewAbortControllerRef.current === controller) {
        reviewAbortControllerRef.current = null;
      }
      if (
        err?.name === 'AbortError' ||
        reqSeq !== reviewRequestSeqRef.current ||
        epochAtStart !== workspaceEpochRef.current
      ) {
        return null;
      }

      // Preserve any completed batch findings if a later batch hit a rate limit or timeout
      if (batchResults.length > 0) {
        const partial = aggregateProjectReviewResults(batchResults, {
          reviewedFileCount: batchResults.reduce((acc, b) => acc + (b.reviewedFiles?.length || 0), 0),
          skippedCount,
        });
        setCodeReviewResult(partial);
      }

      setCodeReviewError({
        code: err?.code || 'PROJECT_REVIEW_FAILED',
        message:
          batchResults.length > 0
            ? `Stopped after ${batchResults.length} of ${batches.length} batches: ${err?.message}`
            : err?.message || 'Failed to complete full-project review.',
      });
      setIsReviewingCode(false);
      setCodeReviewProgress(null);
      return null;
    }
  }, [files, projectName, addActivity]);

  const dismissImpactError = useCallback(() => {
    setImpactError(null);
  }, []);

  const cancelImpactAnalysis = useCallback(() => {
    impactRequestSeqRef.current += 1;
    if (impactAbortControllerRef.current) {
      impactAbortControllerRef.current.abort();
      impactAbortControllerRef.current = null;
    }
    setIsAnalyzingImpact(false);
    setImpactProgress(null);
  }, []);

  const clearImpactAnalysis = useCallback(() => {
    cancelImpactAnalysis();
    setImpactAnalysis(null);
    setImpactError(null);
  }, [cancelImpactAnalysis]);

  const selectImpactHistoryItem = useCallback((historyId) => {
    setImpactHistory((prev) => {
      const match = prev.find((item) => item.id === historyId);
      if (match) {
        setImpactAnalysis(match);
        setImpactError(null);
      }
      return prev;
    });
  }, []);

  const runChangeImpactAnalysis = useCallback(
    async ({ description = '', targetSelection = null } = {}) => {
      const cleanDescription = typeof description === 'string' ? description.trim() : '';
      if (!cleanDescription && !targetSelection?.fileId) {
        setImpactError({
          code: 'EMPTY_DESCRIPTION',
          message: 'Describe the proposed code or architecture change, or pick a specific file/symbol target.',
        });
        return null;
      }

      if (files.length === 0) {
        setImpactError({
          code: 'EMPTY_WORKSPACE',
          message: 'Load or import a repository before running a Change Impact simulation.',
        });
        return null;
      }

      if (impactAbortControllerRef.current) {
        impactAbortControllerRef.current.abort();
      }
      const controller = new AbortController();
      impactAbortControllerRef.current = controller;

      const reqSeq = ++impactRequestSeqRef.current;
      const epochAtStart = workspaceEpochRef.current;
      const effectiveDescription =
        cleanDescription ||
        `Modify ${targetSelection?.symbolName ? `${targetSelection.symbolName} in ` : ''}${targetSelection?.filePath || 'selected file'}`;

      const isStale = () =>
        reqSeq !== impactRequestSeqRef.current ||
        epochAtStart !== workspaceEpochRef.current ||
        controller.signal.aborted;

      setIsAnalyzingImpact(true);
      setImpactError(null);
      setImpactProgress({
        phase: 'parsing',
        label: 'Parsing proposed change & identifying workspace targets...',
      });

      const parsedChange = parseChangeDescription(effectiveDescription);

      try {
        const resolution = await resolveChangeTargets({
          changeDescription: effectiveDescription,
          parsedChange,
          targetSelection,
          files,
          chunks: searchArtifacts.chunks,
          bm25Index: searchArtifacts.bm25Index,
          vectorIndex: getVectorIndex(),
        });

        if (isStale()) return null;

        if (resolution.status === 'ambiguous') {
          const ambiguousRecord = {
            id: `impact-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
            proposedChange: effectiveDescription,
            status: 'ambiguous',
            parsedChange,
            resolvedTargets: resolution.targets,
            ambiguity: resolution.ambiguity,
            retrievalMode: resolution.retrievalMode,
            semanticUsed: resolution.semanticUsed,
            impactedComponents: [],
            directDependents: [],
            indirectDependents: [],
            sharedDependencies: [],
            relatedContext: [],
            dependencyPaths: [],
            graphData: null,
            findings: [],
            totalFindings: 0,
            severityBreakdown: { Critical: 0, High: 0, Medium: 0, Low: 0, Informational: 0 },
            overallAssessment: 'Insufficient Evidence',
            overallConfidence: 'Low',
            blastRadiusScore: 0,
            executiveSummary:
              resolution.ambiguity?.reason ||
              'Multiple matching targets were found. Select the intended file or symbol to narrow the simulation.',
            testRecommendations: {
              totalWorkspaceTestFiles: 0,
              existingTests: [],
              recommendedNewTests: [],
            },
            changeSequence: [],
            uncertainties: resolution.notes || [],
            reasoningMode: 'deterministic_only',
          };
          setImpactAnalysis(ambiguousRecord);
          setIsAnalyzingImpact(false);
          setImpactProgress(null);
          if (impactAbortControllerRef.current === controller) {
            impactAbortControllerRef.current = null;
          }
          return ambiguousRecord;
        }

        if (resolution.status === 'not_found' || resolution.targets.length === 0) {
          const notFoundRecord = {
            id: `impact-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
            proposedChange: effectiveDescription,
            status: 'not_found',
            parsedChange,
            resolvedTargets: [],
            ambiguity: null,
            retrievalMode: resolution.retrievalMode,
            semanticUsed: resolution.semanticUsed,
            impactedComponents: [],
            directDependents: [],
            indirectDependents: [],
            sharedDependencies: [],
            relatedContext: [],
            dependencyPaths: [],
            graphData: null,
            findings: [],
            totalFindings: 0,
            severityBreakdown: { Critical: 0, High: 0, Medium: 0, Low: 0, Informational: 0 },
            overallAssessment: 'Insufficient Evidence',
            overallConfidence: 'High',
            blastRadiusScore: 0,
            executiveSummary:
              'No matching files, symbols, or architectural references were found in the loaded workspace for this change description. No fabricated findings were generated.',
            testRecommendations: {
              totalWorkspaceTestFiles: 0,
              existingTests: [],
              recommendedNewTests: [],
            },
            changeSequence: [],
            uncertainties: resolution.notes || [],
            reasoningMode: 'deterministic_only',
          };
          setImpactAnalysis(notFoundRecord);
          setIsAnalyzingImpact(false);
          setImpactProgress(null);
          if (impactAbortControllerRef.current === controller) {
            impactAbortControllerRef.current = null;
          }
          return notFoundRecord;
        }

        setImpactProgress({
          phase: 'traversing',
          label: `Tracing reverse dependencies from ${resolution.targets.length} resolved target${resolution.targets.length === 1 ? '' : 's'}...`,
        });

        const traversal = traverseDependencyImpact(resolution.targets, files);
        const testIntelligence = discoverTestIntelligence({
          resolvedTargets: resolution.targets,
          traversal,
          files,
          parsedChange,
        });

        setImpactProgress({
          phase: 'retrieving',
          label: 'Collecting bounded source snippets & AST dependency context...',
        });

        const contextBundle = await collectBoundedImpactContext({
          changeDescription: effectiveDescription,
          resolvedTargets: resolution.targets,
          traversal,
          testIntelligence,
          files,
          chunks: searchArtifacts.chunks,
          bm25Index: searchArtifacts.bm25Index,
          vectorIndex: getVectorIndex(),
        });

        if (isStale()) return null;

        const baseUncertainties = collectDeterministicUncertainties({
          resolvedTargets: resolution.targets,
          traversal,
          testIntelligence,
          files,
        });
        const baseGraphOverlay = buildImpactGraphOverlay({
          resolvedTargets: resolution.targets,
          traversal,
          findings: [],
        });

        setImpactProgress({
          phase: 'reasoning',
          label: `Simulating behavioral breakages across ${traversal.impactedComponents.length} component${traversal.impactedComponents.length === 1 ? '' : 's'} with Gemini...`,
        });

        try {
          const aiData = await requestImpactReasoning({
            proposedChange: effectiveDescription,
            projectName,
            parsedChange,
            resolvedTargets: resolution.targets,
            impactedComponents: traversal.impactedComponents,
            dependencyPaths: traversal.dependencyPaths,
            snippets: contextBundle.snippets,
            existingTests: testIntelligence.existingTests,
            signal: controller.signal,
          });

          if (isStale()) return null;

          const mergedTests = {
            totalWorkspaceTestFiles: testIntelligence.totalWorkspaceTestFiles,
            existingTests: testIntelligence.existingTests,
            recommendedNewTests: [
              ...testIntelligence.recommendedNewTests,
              ...(aiData.additionalTestRecommendations || []),
            ],
          };

          const mergedUncertainties = Array.from(
            new Set([
              ...baseUncertainties,
              ...(aiData.additionalUncertainties || []),
            ])
          );

          const graphData = buildImpactGraphOverlay({
            resolvedTargets: resolution.targets,
            traversal,
            findings: aiData.findings || [],
          });

          const fullRecord = {
            id: `impact-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
            proposedChange: effectiveDescription,
            status: 'completed',
            parsedChange,
            resolvedTargets: resolution.targets,
            ambiguity: null,
            retrievalMode: contextBundle.retrievalMode || resolution.retrievalMode,
            semanticUsed: Boolean(contextBundle.semanticUsed || resolution.semanticUsed),
            impactedComponents: traversal.impactedComponents,
            directDependents: traversal.directDependents,
            indirectDependents: traversal.indirectDependents,
            sharedDependencies: traversal.sharedDependencies,
            relatedContext: traversal.relatedContext,
            dependencyPaths: traversal.dependencyPaths,
            cyclesDetected: traversal.cyclesDetected,
            traversalTruncated: traversal.traversalTruncated,
            graphData,
            findings: aiData.findings || [],
            totalFindings: aiData.totalFindings || 0,
            severityBreakdown: aiData.severityBreakdown,
            overallAssessment: aiData.overallAssessment || 'Moderate Impact',
            overallConfidence:
              (aiData.findings || []).some((f) => f.evidenceType === 'verified_dependency' || f.evidenceType === 'evidence_backed_impact')
                ? (aiData.findings || []).some((f) => f.confidence === 'High')
                  ? 'High'
                  : 'Medium'
                : 'Low',
            blastRadiusScore: Math.min(
              100,
              traversal.directDependents.length * 18 +
                traversal.indirectDependents.length * 10 +
                (aiData.totalFindings || 0) * 6
            ),
            executiveSummary: aiData.executiveSummary,
            testRecommendations: mergedTests,
            changeSequence: aiData.changeSequence || [],
            uncertainties: mergedUncertainties,
            rejectedFindingsCount: aiData.rejectedFindingsCount || 0,
            model: aiData.model,
            reasoningMode: 'grounded_ai',
          };

          setImpactAnalysis(fullRecord);
          setImpactHistory((prev) => [fullRecord, ...prev].slice(0, 10));
          setIsAnalyzingImpact(false);
          setImpactProgress(null);
          setAssistantBackendStatus((prev) => ({
            ...prev,
            checked: true,
            reachable: true,
            geminiConfigured: true,
            model: aiData.model || prev.model,
            error: null,
          }));
          if (impactAbortControllerRef.current === controller) {
            impactAbortControllerRef.current = null;
          }

          addActivity(
            'search',
            'Change Impact Simulation',
            `Analyzed "${effectiveDescription.slice(0, 60)}${effectiveDescription.length > 60 ? '...' : ''}" — ${traversal.impactedComponents.length} components, ${fullRecord.totalFindings} risks.`
          );

          return fullRecord;
        } catch (aiErr) {
          if (impactAbortControllerRef.current === controller) {
            impactAbortControllerRef.current = null;
          }
          if (aiErr?.name === 'AbortError' || isStale()) {
            return null;
          }

          // Preserve deterministic dependency & test analysis even when Gemini / backend fails
          const partialRecord = {
            id: `impact-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
            proposedChange: effectiveDescription,
            status: 'partial_deterministic',
            parsedChange,
            resolvedTargets: resolution.targets,
            ambiguity: null,
            retrievalMode: contextBundle.retrievalMode || resolution.retrievalMode,
            semanticUsed: Boolean(contextBundle.semanticUsed || resolution.semanticUsed),
            impactedComponents: traversal.impactedComponents,
            directDependents: traversal.directDependents,
            indirectDependents: traversal.indirectDependents,
            sharedDependencies: traversal.sharedDependencies,
            relatedContext: traversal.relatedContext,
            dependencyPaths: traversal.dependencyPaths,
            cyclesDetected: traversal.cyclesDetected,
            traversalTruncated: traversal.traversalTruncated,
            graphData: baseGraphOverlay,
            findings: [],
            totalFindings: 0,
            severityBreakdown: { Critical: 0, High: 0, Medium: 0, Low: 0, Informational: 0 },
            overallAssessment:
              traversal.directDependents.length > 0 ? 'Moderate Impact' : 'Low Impact',
            overallConfidence: 'Medium',
            blastRadiusScore: Math.min(100, traversal.impactedComponents.length * 12),
            executiveSummary: `Deterministic dependency mapping identified ${traversal.impactedComponents.length} affected component${traversal.impactedComponents.length === 1 ? '' : 's'} (${traversal.directDependents.length} direct, ${traversal.indirectDependents.length} indirect dependent${traversal.indirectDependents.length === 1 ? '' : 's'}). AI risk reasoning could not complete (${aiErr?.message || 'backend unavailable'}).`,
            testRecommendations: testIntelligence,
            changeSequence: [],
            uncertainties: [
              ...baseUncertainties,
              `AI reasoning unavailable (${aiErr?.message || 'connection error'}); semantic behavioral risks were not evaluated by Gemini.`,
            ],
            reasoningMode: 'deterministic_partial',
          };

          setImpactAnalysis(partialRecord);
          setImpactError({
            code: aiErr?.code || 'IMPACT_REASONING_FAILED',
            message: aiErr?.message || 'Failed to run Gemini impact reasoning.',
          });
          if (aiErr?.code === 'MISSING_API_KEY') {
            setAssistantBackendStatus((prev) => ({
              ...prev,
              checked: true,
              reachable: true,
              geminiConfigured: false,
              error: aiErr.message,
            }));
          } else if (aiErr?.code === 'BACKEND_UNREACHABLE') {
            setAssistantBackendStatus((prev) => ({
              ...prev,
              checked: true,
              reachable: false,
              geminiConfigured: false,
              error: aiErr.message,
            }));
          }
          setIsAnalyzingImpact(false);
          setImpactProgress(null);
          return partialRecord;
        }
      } catch (err) {
        if (impactAbortControllerRef.current === controller) {
          impactAbortControllerRef.current = null;
        }
        if (err?.name === 'AbortError' || isStale()) {
          return null;
        }
        setImpactError({
          code: err?.code || 'IMPACT_ANALYSIS_FAILED',
          message: err?.message || 'Failed to analyze proposed change.',
        });
        setIsAnalyzingImpact(false);
        setImpactProgress(null);
        return null;
      }
    },
    [files, searchArtifacts, projectName, getVectorIndex, addActivity]
  );

  return (
    <WorkspaceContext.Provider
      value={{
        projectName,
        updateProjectName,
        files,
        importFiles,
        loadSampleProject,
        removeFile,
        clearAllFiles,
        activeTab,
        setActiveTab,
        activityLog,
        clearActivityLog,
        selectedFile,
        setSelectedFile,
        selectedLineRange,
        setSelectedLineRange,
        openFileAtLine,
        searchQuery,
        setSearchQuery,
        searchResults,
        isSearching,
        executeSearch,
        searchMode,
        setSearchMode,
        lastSearchMeta,
        embeddingStatus,
        isIndexingEmbeddings:
          embeddingStatus.status === 'loading_model' || embeddingStatus.status === 'indexing',
        assistantMessages,
        isAssistantLoading,
        assistantError,
        assistantBackendStatus,
        askAssistant,
        clearAssistantConversation,
        cancelAssistantRequest,
        refreshAssistantHealth,
        dismissAssistantError,
        codeReviewResult,
        isReviewingCode,
        codeReviewProgress,
        codeReviewError,
        runFileCodeReview,
        runProjectCodeReview,
        cancelCodeReview,
        clearCodeReview,
        dismissCodeReviewError,
        impactAnalysis,
        impactHistory,
        isAnalyzingImpact,
        impactProgress,
        impactError,
        runChangeImpactAnalysis,
        selectImpactHistoryItem,
        cancelImpactAnalysis,
        clearImpactAnalysis,
        dismissImpactError,
        placeholderModal,
        openPlaceholder,
        closePlaceholder,
        projectSource,
        isGitHubModalOpen,
        openGitHubModal,
        closeGitHubModal,
        githubImportState,
        importFromGitHub,
        cancelGitHubImport,
        lastImportSummary,
        dismissImportSummary,
        isRestoringWorkspace,
        storageStatus,
        storageError,
        hasUnsavedChanges,
        restoreFailed,
        dismissStorageError,
        retryRestoreWorkspace,
        syncWorkspaceToStorage,
        structuralMetrics,
        architectureModel,
        interviewPrep,
        testSuiteResult,
        isGeneratingTests,
        testGenerationError,
        testReviewState,
        generateProjectTests,
        clearTestSuite,
        dismissTestGenerationError,
        setTargetReviewStatus,
        updateTargetDraftCode,
        resetTargetDraft,
        totalFunctions: structuralMetrics.totalFunctions,
        totalClasses: structuralMetrics.totalClasses,
        totalVariables: structuralMetrics.totalVariables,
        totalImports: structuralMetrics.totalImports,
        totalExports: structuralMetrics.totalExports,
      }}
    >
      {children}
    </WorkspaceContext.Provider>
  );
}

export function useWorkspace() {
  const context = useContext(WorkspaceContext);
  if (!context) {
    throw new Error('useWorkspace must be used within a WorkspaceProvider');
  }
  return context;
}
