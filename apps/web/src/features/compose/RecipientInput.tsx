// "To" field: paste addresses or upload a CSV/TXT list, then review what will be sent.
import { useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { FileIcon, UploadIcon, XIcon } from '@/components/ui/icons';
import { inputClass } from '@/components/ui/field-styles';
import { pluralize } from '@/lib/format';
import { useToast } from '@/components/toast/toast-context';
import {
  mergeRecipients,
  parseFile,
  parseText,
  MAX_RECIPIENTS,
  type InvalidEntry,
  type ParseResult,
} from './recipients';

const CHIP_LIMIT = 200; // render at most this many chips; the count is always exact

interface ImportReport {
  source: string;
  added: number;
  alreadyPresent: number;
  duplicatesInSource: number;
  invalid: InvalidEntry[];
  warnings: string[];
}

interface Props {
  id: string;
  value: string[];
  onChange: (next: string[]) => void;
  error?: string;
}

export function RecipientInput({ id, value, onChange, error }: Props) {
  const toast = useToast();
  const fileRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState('');
  const [report, setReport] = useState<ImportReport | null>(null);
  const [parsing, setParsing] = useState(false);
  const [showAllInvalid, setShowAllInvalid] = useState(false);
  const reportId = useId();

  function apply(result: ParseResult, source: string) {
    const merged = mergeRecipients(value, result.valid);
    onChange(merged.list);
    setShowAllInvalid(false);
    setReport({
      source,
      added: merged.added,
      alreadyPresent: merged.alreadyPresent,
      duplicatesInSource: result.duplicates,
      invalid: result.invalid,
      warnings: result.warnings,
    });
    if (merged.list.length > MAX_RECIPIENTS) {
      toast.error(
        'Too many recipients',
        `A campaign can have at most ${MAX_RECIPIENTS.toLocaleString()} recipients. Remove some or split the list.`,
      );
    }
  }

  function addDraft() {
    if (!draft.trim()) return;
    const result = parseText(draft);
    apply(result, 'pasted text');
    if (result.invalid.length === 0) setDraft('');
  }

  async function onFiles(files: FileList | null) {
    if (!files?.length) return;
    setParsing(true);
    try {
      for (const file of Array.from(files)) {
        try {
          apply(await parseFile(file), file.name);
        } catch (err) {
          setReport(null);
          toast.error('Could not read file', err instanceof Error ? err.message : String(err));
        }
      }
    } finally {
      setParsing(false);
      if (fileRef.current) fileRef.current.value = ''; // allow re-uploading the same file
    }
  }

  const remove = (email: string) => onChange(value.filter((e) => e !== email));
  const invalidShown = showAllInvalid ? report?.invalid : report?.invalid.slice(0, 5);

  return (
    <div className="space-y-3">
      <div className="flex flex-col gap-2 sm:flex-row">
        <textarea
          id={id}
          rows={2}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              addDraft();
            }
          }}
          placeholder="Paste or type emails, separated by commas, spaces or new lines"
          aria-invalid={error ? true : undefined}
          aria-describedby={`${id}-help ${report ? reportId : ''} ${error ? `${id}-error` : ''}`}
          className={`${inputClass(Boolean(error))} min-h-[2.75rem] resize-y`}
        />
        <div className="flex gap-2 sm:flex-col">
          <Button onClick={addDraft} disabled={!draft.trim()} size="sm" className="sm:w-full">
            Add
          </Button>
          <Button
            size="sm"
            variant="outline-brand"
            icon={<UploadIcon className="h-4 w-4" />}
            loading={parsing}
            onClick={() => fileRef.current?.click()}
            className="sm:w-full"
          >
            Upload list
          </Button>
          <input
            ref={fileRef}
            type="file"
            accept=".csv,.txt,text/csv,text/plain"
            multiple
            className="sr-only"
            tabIndex={-1}
            aria-label="Upload a CSV or text file with email addresses"
            onChange={(e) => void onFiles(e.target.files)}
          />
        </div>
      </div>
      <p id={`${id}-help`} className="text-xs text-ink-500">
        CSV files: an “email” column is used if present, otherwise every cell is scanned. Duplicates
        are removed automatically. Ctrl/⌘+Enter adds pasted text.
      </p>

      {report && (
        <div
          id={reportId}
          role="status"
          className={`rounded-lg border p-3 text-sm ${
            report.invalid.length || report.warnings.length
              ? 'border-amber-200 bg-amber-50'
              : 'border-brand-200 bg-brand-50'
          }`}
        >
          <p className="flex flex-wrap items-center gap-x-2 font-medium text-ink-900">
            <FileIcon className="h-4 w-4 text-ink-500" />
            {report.source}: {pluralize(report.added, 'address', 'addresses')} added
          </p>
          <ul className="mt-1 space-y-0.5 text-ink-700">
            {report.duplicatesInSource + report.alreadyPresent > 0 && (
              <li>
                {pluralize(report.duplicatesInSource + report.alreadyPresent, 'duplicate')} skipped
              </li>
            )}
            {report.warnings.map((w) => (
              <li key={w} className="text-amber-800">
                {w}
              </li>
            ))}
            {report.invalid.length > 0 && (
              <li className="text-amber-800">
                {pluralize(report.invalid.length, 'invalid entry', 'invalid entries')} not added:
              </li>
            )}
          </ul>
          {invalidShown && invalidShown.length > 0 && (
            <ul className="mt-2 max-h-40 space-y-0.5 overflow-y-auto rounded-md bg-white/70 p-2 font-mono text-xs text-ink-700">
              {invalidShown.map((inv, i) => (
                <li key={`${inv.row}-${i}`}>
                  {inv.row !== null && <span className="text-ink-400">row {inv.row}: </span>}
                  {inv.value} <span className="text-ink-400">— {inv.reason}</span>
                </li>
              ))}
            </ul>
          )}
          {report.invalid.length > 5 && (
            <button
              type="button"
              onClick={() => setShowAllInvalid((v) => !v)}
              className="mt-1 text-xs font-medium text-amber-900 underline"
            >
              {showAllInvalid ? 'Show fewer' : `Show all ${report.invalid.length}`}
            </button>
          )}
        </div>
      )}

      <div className="rounded-lg border border-line">
        <div className="flex items-center justify-between border-b border-line px-3 py-2">
          <p className="text-sm font-medium text-ink-700" aria-live="polite">
            {pluralize(value.length, 'valid recipient')}
          </p>
          {value.length > 0 && (
            <button
              type="button"
              onClick={() => {
                onChange([]);
                setReport(null);
              }}
              className="text-xs font-medium text-ink-500 hover:text-red-600"
            >
              Clear all
            </button>
          )}
        </div>
        {value.length === 0 ? (
          <p className="px-3 py-4 text-sm text-ink-400">No recipients yet.</p>
        ) : (
          <ul
            aria-label="Recipients"
            className="flex max-h-48 flex-wrap gap-1.5 overflow-y-auto p-3"
          >
            {value.slice(0, CHIP_LIMIT).map((email) => (
              <li
                key={email}
                className="inline-flex items-center gap-1 rounded-full bg-canvas py-0.5 pl-2.5 pr-1 text-xs text-ink-700 ring-1 ring-inset ring-line"
              >
                {email}
                <button
                  type="button"
                  onClick={() => remove(email)}
                  className="rounded-full p-0.5 text-ink-400 hover:bg-white hover:text-red-600"
                  aria-label={`Remove ${email}`}
                >
                  <XIcon className="h-3 w-3" />
                </button>
              </li>
            ))}
            {value.length > CHIP_LIMIT && (
              <li className="px-2 py-0.5 text-xs text-ink-500">
                and {(value.length - CHIP_LIMIT).toLocaleString()} more
              </li>
            )}
          </ul>
        )}
      </div>
      {error && (
        <p id={`${id}-error`} role="alert" className="text-sm text-red-600">
          {error}
        </p>
      )}
    </div>
  );
}
