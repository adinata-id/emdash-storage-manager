/** @jsxRuntime automatic @jsxImportSource react */
import { Banner, Button, Dialog, Input, Loader, Meter } from "@cloudflare/kumo";
import { useLingui } from "@lingui/react";
import {
  QueryClient,
  QueryClientProvider,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import * as React from "react";
import { apiFetch } from "emdash/plugin-utils";

import { messages } from "./messages.js";

const API_BASE = "/_emdash/api/plugins/storage-manager";
const STATUS_QUERY_KEY = ["storage-manager", "status"];

// Vite pre-bundles the admin's copy of react-query inside its own optimized
// chunk, which gives plugin admin modules a second module instance in dev.
// A page-local client keeps hooks and provider on the same context everywhere.
const pageQueryClient = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});

const EMPTY_FORM = {
  endpoint: "",
  bucket: "",
  region: "",
  accessKeyId: "",
  secretAccessKey: "",
};

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${index === 0 ? Math.round(value) : Number(value.toFixed(1))} ${units[index]}`;
}

function formatBytePair(done, total) {
  if (!Number.isFinite(total) || total <= 0) return "0 B";
  if (total < 1024) return `${Math.round(done)} / ${Math.round(total)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = total;
  let index = -1;
  do {
    value /= 1024;
    index += 1;
  } while (value >= 1024 && index < units.length - 1);
  const factor = 1024 ** (index + 1);
  const format = (input) => String(Number((input / factor).toFixed(1)));
  return `${format(done)} / ${format(total)} ${units[index]}`;
}

function fill(template, values) {
  return String(template).replace(/\{(\w+)\}/g, (match, key) =>
    Object.prototype.hasOwnProperty.call(values, key) ? String(values[key]) : match,
  );
}

function formatApiError(apiError, text) {
  const code = apiError?.code;
  const serverMessage = typeof apiError?.message === "string" ? apiError.message : "";
  const translated = code ? text.errors[code] : undefined;
  if (code === "S3_TEST_FAILED") {
    if (translated && serverMessage) return `${translated} ${serverMessage}`;
    return translated || serverMessage || text.errors.GENERIC;
  }
  return translated || serverMessage || text.errors.GENERIC;
}

function progressLabel(job, text) {
  if (job.action === "cleanup") return text.progressCleanup;
  if (job.action === "to-s3") {
    return job.phase === "verify" ? text.progressS3Verify : text.progressS3Copy;
  }
  return job.phase === "verify" ? text.progressLocalVerify : text.progressLocalCopy;
}

function completedMessage(job, text) {
  if (job.action === "to-s3") return text.jobCompletedS3;
  if (job.action === "to-local") return text.jobCompletedLocal;
  return text.jobCompletedCleanup;
}

export function StoragePage() {
  const { i18n } = useLingui();
  const locale = typeof i18n?.locale === "string" ? i18n.locale : "en";
  const text = locale.startsWith("id") ? messages.id : messages.en;

  const call = React.useCallback(
    async (path, body) => {
      let response;
      try {
        response = await apiFetch(
          `${API_BASE}/${path}`,
          body === undefined
            ? { method: "GET" }
            : {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(body),
              },
        );
      } catch {
        const error = new Error(text.errors.GENERIC);
        error.code = "GENERIC";
        throw error;
      }
      let payload = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      if (!response.ok || payload?.success === false) {
        const apiError = payload?.error ?? {};
        const error = new Error(formatApiError(apiError, text));
        error.code = typeof apiError.code === "string" ? apiError.code : "GENERIC";
        throw error;
      }
      return payload?.data;
    },
    [text],
  );

  const queryClient = useQueryClient();
  const statusQuery = useQuery({
    queryKey: STATUS_QUERY_KEY,
    queryFn: () => call("status"),
    refetchInterval: (query) =>
      query.state.data?.job?.status === "running" ? 1000 : false,
  });
  const status = statusQuery.data;

  const [form, setForm] = React.useState(() => ({ ...EMPTY_FORM }));
  const [foreignObjects, setForeignObjects] = React.useState(0);
  const [dialogAction, setDialogAction] = React.useState(null);
  const seeded = React.useRef(false);

  React.useEffect(() => {
    if (!status || seeded.current) return;
    seeded.current = true;
    setForm({
      endpoint: status.s3?.endpoint ?? "",
      bucket: status.s3?.bucket ?? "",
      region: status.s3?.region ?? "",
      accessKeyId: status.s3?.accessKeyId ?? "",
      secretAccessKey: "",
    });
  }, [status]);

  const saveMutation = useMutation({
    mutationFn: (values) => call("config", values),
    onSuccess: async (result) => {
      setForeignObjects(typeof result?.foreignObjects === "number" ? result.foreignObjects : 0);
      await queryClient.invalidateQueries({ queryKey: STATUS_QUERY_KEY });
      const next = queryClient.getQueryData(STATUS_QUERY_KEY);
      if (next) {
        setForm({
          endpoint: next.s3?.endpoint ?? "",
          bucket: next.s3?.bucket ?? "",
          region: next.s3?.region ?? "",
          accessKeyId: next.s3?.accessKeyId ?? "",
          secretAccessKey: "",
        });
      } else {
        setForm((prev) => ({ ...prev, secretAccessKey: "" }));
      }
    },
  });

  const startMutation = useMutation({
    mutationFn: (action) => call("start", { action }),
    onSuccess: (job) => {
      queryClient.setQueryData(STATUS_QUERY_KEY, (prev) => (prev ? { ...prev, job } : prev));
      void queryClient.invalidateQueries({ queryKey: STATUS_QUERY_KEY });
    },
  });

  const cancelMutation = useMutation({
    mutationFn: () => call("cancel", {}),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: STATUS_QUERY_KEY });
    },
  });

  const header = (
    <div>
      <h1 className="text-2xl font-semibold leading-6">{text.title}</h1>
      <p className="mt-1.5 max-w-2xl text-sm leading-5 text-kumo-subtle">{text.subtitle}</p>
    </div>
  );

  if (statusQuery.isLoading) {
    return (
      <div className="max-w-4xl pb-6">
        {header}
        <div className="mt-6">
          <div className="mt-3 divide-y divide-kumo-line overflow-hidden rounded-xl border border-kumo-line bg-kumo-base">
            <div className="px-4 py-4">
              <Loader size="sm" aria-label={text.loading} />
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (statusQuery.isError || !status) {
    return (
      <div className="max-w-4xl pb-6">
        {header}
        <div className="mt-6">
          <Banner
            variant="error"
            title={text.loadFailed}
            description={statusQuery.error?.message ?? text.unknownError}
            role="alert"
          />
        </div>
      </div>
    );
  }

  const mode = status.mode;
  const job = status.job;
  const running = job?.status === "running";
  const hasSavedS3 = Boolean(status.s3);
  const formDisabled = !status.encryptionKey || running;
  const localFiles = status.local;

  const updateField = (field) => (event) => {
    const value = event.target.value;
    setForm((prev) => ({ ...prev, [field]: value }));
  };

  const handleSave = (event) => {
    event.preventDefault();
    if (formDisabled || saveMutation.isPending) return;
    saveMutation.mutate({ ...form });
  };

  const openDialog = (action) => {
    startMutation.reset();
    setDialogAction(action);
  };

  const handleConfirm = () => {
    const action = dialogAction;
    if (!action) return;
    setDialogAction(null);
    startMutation.mutate(action);
  };

  const dialogs = {
    "to-s3": {
      title: text.confirmToS3Title,
      body: text.confirmToS3Body,
      confirm: text.confirmToS3Button,
      variant: "primary",
    },
    "to-local": {
      title: text.confirmToLocalTitle,
      body: text.confirmToLocalBody,
      confirm: text.confirmToLocalButton,
      variant: "outline",
    },
    cleanup: {
      title: text.confirmCleanupTitle,
      body: text.confirmCleanupBody,
      confirm: text.confirmCleanupButton,
      variant: "destructive",
    },
  };
  const activeDialog = dialogAction ? dialogs[dialogAction] : null;

  return (
    <div className="max-w-4xl pb-6">
      {header}

      <div className="mt-6 grid gap-8">
        <section>
          <h2 className="text-lg font-semibold leading-6">{text.statusTitle}</h2>
          <div className="mt-3 divide-y divide-kumo-line overflow-hidden rounded-xl border border-kumo-line bg-kumo-base">
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-4">
              <span className="text-sm font-semibold">{text.activeStorage}</span>
              <span className="text-sm tabular-nums">
                {mode === "s3" ? `S3: ${status.s3?.bucket ?? ""}` : text.localDisk}
              </span>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-4">
              <span className="text-sm font-semibold">{text.localFiles}</span>
              <span className="text-sm tabular-nums text-kumo-subtle">
                {localFiles
                  ? `${localFiles.files} file · ${formatBytes(localFiles.bytes)}`
                  : text.localUnavailable}
              </span>
            </div>
            {mode === "s3" && (
              <p className="px-4 py-4 text-sm leading-5 text-kumo-subtle">{text.s3BackupNote}</p>
            )}
          </div>
        </section>

        <section>
          <h2 className="text-lg font-semibold leading-6">{text.connectionTitle}</h2>
          <div className="mt-3 divide-y divide-kumo-line overflow-hidden rounded-xl border border-kumo-line bg-kumo-base">
            {!status.encryptionKey && (
              <div className="px-4 py-4">
                <Banner
                  variant="alert"
                  title={text.encryptionMissingTitle}
                  description={text.encryptionMissingDescription}
                  role="status"
                />
              </div>
            )}
            {foreignObjects > 0 && (
              <div className="px-4 py-4">
                <Banner variant="alert" title={text.foreignWarning} role="status" />
              </div>
            )}
            <form onSubmit={handleSave} className="grid gap-4 px-4 py-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <Input
                  label={text.endpoint}
                  value={form.endpoint}
                  onChange={updateField("endpoint")}
                  readOnly={mode === "s3"}
                  disabled={formDisabled}
                />
                <Input
                  label={text.bucket}
                  value={form.bucket}
                  onChange={updateField("bucket")}
                  readOnly={mode === "s3"}
                  disabled={formDisabled}
                />
                <Input
                  label={text.region}
                  value={form.region}
                  onChange={updateField("region")}
                  disabled={formDisabled}
                />
                <Input
                  label={text.accessKeyId}
                  value={form.accessKeyId}
                  onChange={updateField("accessKeyId")}
                  disabled={formDisabled}
                />
                <Input
                  label={text.secretAccessKey}
                  type="password"
                  autoComplete="new-password"
                  value={form.secretAccessKey}
                  onChange={updateField("secretAccessKey")}
                  description={hasSavedS3 ? text.secretSavedDescription : undefined}
                  disabled={formDisabled}
                />
              </div>
              <p className="text-sm leading-5 text-kumo-subtle">{text.s3Help}</p>
              {saveMutation.isError && (
                <Banner
                  variant="error"
                  title={text.saveFailed}
                  description={saveMutation.error?.message ?? text.unknownError}
                  role="alert"
                />
              )}
              <div className="flex flex-wrap items-center justify-end gap-2">
                <Button
                  type="submit"
                  variant="primary"
                  loading={saveMutation.isPending}
                  disabled={formDisabled || saveMutation.isPending}
                >
                  {text.saveButton}
                </Button>
              </div>
            </form>
          </div>
        </section>

        <section>
          <h2 className="text-lg font-semibold leading-6">{text.transferTitle}</h2>
          <div className="mt-3 divide-y divide-kumo-line overflow-hidden rounded-xl border border-kumo-line bg-kumo-base">
            <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-4">
              <p className="max-w-2xl text-sm leading-5 text-kumo-subtle">
                {mode === "s3"
                  ? text.transferS3Description
                  : hasSavedS3
                    ? text.transferLocalDescription
                    : text.configureFirst}
              </p>
              <div className="flex flex-wrap items-center justify-end gap-2">
                {mode === "local" && hasSavedS3 && (
                  <Button variant="primary" onClick={() => openDialog("to-s3")} disabled={running}>
                    {text.moveToS3}
                  </Button>
                )}
                {mode === "s3" && (
                  <>
                    <Button
                      variant="outline"
                      onClick={() => openDialog("to-local")}
                      disabled={running}
                    >
                      {text.backToLocal}
                    </Button>
                    {localFiles && localFiles.files > 0 && (
                      <Button
                        variant="destructive"
                        onClick={() => openDialog("cleanup")}
                        disabled={running}
                      >
                        {text.deleteLocal}
                      </Button>
                    )}
                  </>
                )}
              </div>
            </div>
            {startMutation.isError && (
              <div className="px-4 py-4">
                <Banner
                  variant="error"
                  title={text.startFailed}
                  description={startMutation.error?.message ?? text.unknownError}
                  role="alert"
                />
              </div>
            )}
          </div>
        </section>

        {job && (
          <section>
            <h2 className="text-lg font-semibold leading-6">{text.progressTitle}</h2>
            <div className="mt-3 divide-y divide-kumo-line overflow-hidden rounded-xl border border-kumo-line bg-kumo-base">
              <div className="grid gap-4 px-4 py-4">
                <Meter
                  label={progressLabel(job, text)}
                  value={Math.min(job.doneFiles ?? 0, job.totalFiles || 1)}
                  max={job.totalFiles || 1}
                  customValue={`${job.doneFiles} / ${job.totalFiles} file · ${formatBytePair(job.doneBytes, job.totalBytes)}`}
                />
                {running && (
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    <Button
                      variant="outline"
                      onClick={() => cancelMutation.mutate()}
                      loading={cancelMutation.isPending}
                      disabled={cancelMutation.isPending}
                    >
                      {text.cancelJob}
                    </Button>
                  </div>
                )}
              </div>
              {cancelMutation.isError && (
                <div className="px-4 py-4">
                  <Banner
                    variant="error"
                    title={text.cancelFailed}
                    description={cancelMutation.error?.message ?? text.unknownError}
                    role="alert"
                  />
                </div>
              )}
              {job.status !== "running" && (
                <div className="px-4 py-4">
                  <Banner
                    variant={
                      job.status === "failed"
                        ? "error"
                        : job.status === "cancelled"
                          ? "alert"
                          : "default"
                    }
                    title={
                      job.status === "completed"
                        ? completedMessage(job, text)
                        : job.status === "failed"
                          ? text.jobFailedTitle
                          : text.jobCancelledTitle
                    }
                    description={
                      job.status === "failed"
                        ? job.message || text.unknownError
                        : job.status === "cancelled"
                          ? text.jobCancelledDescription
                          : undefined
                    }
                    role={job.status === "failed" ? "alert" : "status"}
                  />
                </div>
              )}
              {job.errorCount > 0 && (
                <div className="px-4 py-4">
                  <ul className="grid gap-2 list-disc ps-5 text-sm text-kumo-danger">
                    {(job.errors ?? []).map((entry, index) => (
                      <li key={`${entry.key}-${index}`}>
                        {entry.key ? (
                          <>
                            <span className="font-mono break-all">{entry.key}</span>{" "}
                          </>
                        ) : null}
                        {entry.message}
                      </li>
                    ))}
                  </ul>
                  {job.errorCount > (job.errors?.length ?? 0) && (
                    <p className="mt-3 text-sm text-kumo-subtle">
                      {fill(text.moreErrors, {
                        count: job.errorCount - (job.errors?.length ?? 0),
                      })}
                    </p>
                  )}
                </div>
              )}
            </div>
          </section>
        )}
      </div>

      <Dialog.Root
        open={dialogAction !== null}
        onOpenChange={(open) => {
          if (!open) setDialogAction(null);
        }}
        role={dialogAction === "cleanup" ? "alertdialog" : "dialog"}
      >
        <Dialog className="p-6">
          <Dialog.Title className="text-lg font-semibold leading-6">
            {activeDialog?.title ?? ""}
          </Dialog.Title>
          <Dialog.Description className="mt-1.5 text-sm leading-5 text-kumo-subtle">
            {activeDialog?.body ?? ""}
          </Dialog.Description>
          <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
            <Button variant="outline" onClick={() => setDialogAction(null)}>
              {text.cancelButton}
            </Button>
            <Button
              variant={activeDialog?.variant ?? "primary"}
              onClick={handleConfirm}
              loading={startMutation.isPending}
              disabled={startMutation.isPending}
            >
              {activeDialog?.confirm ?? ""}
            </Button>
          </div>
        </Dialog>
      </Dialog.Root>
    </div>
  );
}

function StoragePageWithQueryClient() {
  return (
    <QueryClientProvider client={pageQueryClient}>
      <StoragePage />
    </QueryClientProvider>
  );
}

export const pages = {
  "/storage": StoragePageWithQueryClient,
};
