import { useEffect, useMemo, useRef, useState, type FormEvent, type RefObject } from "react";
import { CircleAlert, CircleCheck, FileCode2, Globe, LoaderCircle, Search, Sparkles, SquareTerminal } from "lucide-react";
import { searchStudioLanguages, type StudioLanguageCategory, type StudioToolchainStatus } from "@paperclipai/shared";
import type { StudioCatalog, StudioCatalogLanguage } from "@/api/studio";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import { LanguageLogo } from "./LanguageLogo";
import { GitHubMark } from "./GitHubMark";
import { ProgressBar } from "@/components/ui/progress-bar";
import { Mascot } from "../mascot/Mascot";

export interface NewStudioAppInput {
  name: string;
  language: string;
  description: string | null;
  gitUrl: string | null;
}

interface NewStudioAppSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  catalog: StudioCatalog | undefined;
  /** Opens on this language, or on "github" for cloning. */
  startWith?: string | null;
  onCreate: (input: NewStudioAppInput) => Promise<void>;
  /** The control that opened the sheet. Focus goes back to it when the sheet closes. */
  returnFocusRef?: RefObject<HTMLElement | null>;
}

function LanguageDetail({
  language,
  toolchain,
  onChange,
}: {
  language: StudioCatalogLanguage;
  toolchain: StudioToolchainStatus | undefined;
  onChange: () => void;
}) {
  const KindIcon = language.kind === "cli" ? SquareTerminal : Globe;
  return (
    <div className="flex shrink-0 flex-col gap-3 rounded-2xl border border-primary/40 bg-linear-to-br from-primary/10 to-card p-4" data-testid="studio-language-detail">
      <div className="flex items-center gap-3">
        <LanguageLogo language={language} size="xl" />
        <div className="min-w-0 flex-1">
          <p className="line-clamp-2 text-lg font-semibold leading-tight">{language.name}</p>
          <p className="text-sm text-muted-foreground">{language.blurb}</p>
        </div>
        <Button type="button" variant="outline" size="sm" onClick={onChange} data-testid="studio-change-language">
          Change
        </Button>
      </div>
      <div className="flex flex-wrap gap-1.5 text-xs">
        <span className="flex items-center gap-1 rounded-full bg-background/80 px-2 py-0.5">
          <KindIcon className="size-3" />
          {language.kind === "cli" ? "Prints to the console" : language.kind === "static" ? "Website, served by Automa" : "Web app with a live preview"}
        </span>
        {language.requires ? (
          toolchain?.available ? (
            <span className="flex items-center gap-1 rounded-full bg-background/80 px-2 py-0.5 text-(--status-agent-running)">
              <CircleCheck className="size-3" /> {language.requires} is installed
            </span>
          ) : (
            <span className="flex items-center gap-1 rounded-full bg-background/80 px-2 py-0.5 text-destructive">
              <CircleAlert className="size-3" /> Needs {language.requires}
            </span>
          )
        ) : (
          <span className="flex items-center gap-1 rounded-full bg-background/80 px-2 py-0.5 text-(--status-agent-running)">
            <CircleCheck className="size-3" /> Nothing to install
          </span>
        )}
      </div>
      {language.requires && !toolchain?.available ? (
        <p className="text-xs text-muted-foreground">
          {toolchain?.installCommand ? `Automa can install it for you when you run the app (${toolchain.installCommand}).` : toolchain?.note ?? "Install it on this device to run the app."}
        </p>
      ) : null}
      {language.run ? (
        <div className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">Runs with</span>
          <code className="truncate rounded-md bg-background/80 px-2 py-1 font-mono text-xs">{language.run}</code>
        </div>
      ) : null}
      {language.starterFiles?.length ? (
        <div className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">Starts with</span>
          <div className="flex flex-wrap gap-1">
            {language.starterFiles.map((file) => (
              <span key={file} className="flex items-center gap-1 rounded-md bg-background/80 px-1.5 py-0.5 font-mono text-xs">
                <FileCode2 className="size-3 text-muted-foreground" /> {file}
              </span>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function repoNameFrom(url: string): string {
  const match = url.trim().match(/\/([^/]+?)(?:\.git)?\/?$/);
  return match?.[1]?.replace(/[-_]+/g, " ").trim() ?? "";
}

/**
 * Start a Studio app: pick one of the languages (search or browse by
 * category), name it, and optionally describe it so the AI assistant builds
 * it. Or paste a GitHub link to clone a repository.
 */
export function NewStudioAppSheet({ open, onOpenChange, catalog, startWith = null, onCreate, returnFocusRef }: NewStudioAppSheetProps) {
  const [mode, setMode] = useState<"new" | "git">("new");
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<StudioLanguageCategory>("popular");
  const [languageId, setLanguageId] = useState<string | null>(null);
  /** The list shows until a language is picked, then folds away. */
  const [browsing, setBrowsing] = useState(true);
  const [name, setName] = useState("");
  const [nameTouched, setNameTouched] = useState(false);
  const [description, setDescription] = useState("");
  const [gitUrl, setGitUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Whether an app is being made: it outlasts closing and opening the sheet again (that used
  // to say it was not, and a second tap made the same app twice).
  const creating = useRef(false);
  useEffect(() => {
    if (!open) return;
    setError(null);
    setBusy(creating.current);
    if (startWith === "github") setMode("git");
    else if (startWith) {
      setMode("new");
      setQuery("");
      setLanguageId(startWith);
      setBrowsing(false);
    }
  }, [open, startWith]);

  const toolchains = useMemo(() => new Map<string, StudioToolchainStatus>((catalog?.toolchains ?? []).map((status) => [status.languageId, status])), [catalog]);
  const languages = catalog?.languages ?? [];
  const shown = useMemo(() => {
    if (query.trim()) return searchStudioLanguages(query, languages);
    return languages.filter((language) => (category === "popular" ? language.popular : language.category === category));
  }, [languages, query, category]);
  const selected = languages.find((language) => language.id === languageId) ?? null;

  useEffect(() => {
    if (mode === "git" && !nameTouched) setName(repoNameFrom(gitUrl));
  }, [gitUrl, mode, nameTouched]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim()) return setError("Give your app a name.");
    if (mode === "new" && !selected) return setError("Pick a language.");
    if (mode === "git" && !/^https:\/\//.test(gitUrl.trim())) return setError("Paste an https:// link to a Git repository.");
    if (creating.current) return;
    creating.current = true;
    setBusy(true);
    setError(null);
    try {
      await onCreate({
        name: name.trim(),
        language: mode === "git" ? "auto" : selected!.id,
        description: description.trim() || null,
        gitUrl: mode === "git" ? gitUrl.trim() : null,
      });
      setQuery("");
      setLanguageId(null);
      setName("");
      setNameTouched(false);
      setDescription("");
      setGitUrl("");
    } catch (createError) {
      setError(createError instanceof Error ? createError.message : "Couldn't create the app");
    } finally {
      creating.current = false;
      setBusy(false);
    }
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="bottom"
        className="h-(--sz-85vh) gap-0 rounded-t-xl p-0 md:inset-x-auto md:left-1/2 md:w-full md:max-w-2xl md:-translate-x-1/2"
        data-testid="new-studio-app"
        // No SheetTrigger, so focus is sent back to the opener by hand; otherwise it drops to the page body.
        onCloseAutoFocus={(event) => {
          const opener = returnFocusRef?.current;
          if (!opener?.isConnected) return;
          event.preventDefault();
          opener.focus();
        }}
      >
        <SheetHeader className="border-b border-border">
          <SheetTitle>New app</SheetTitle>
          <SheetDescription>Pick a language, name it, and it boots up ready to run.</SheetDescription>
          <div className="flex gap-1 rounded-lg bg-muted p-1" role="tablist" aria-label="How to start">
            {(
              [
                ["new", "Start fresh"],
                ["git", "Clone from GitHub"],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={mode === id}
                onClick={() => setMode(id)}
                className={cn("flex flex-1 items-center justify-center gap-1.5 rounded-md py-1.5 text-sm", mode === id ? "bg-background font-medium shadow-sm" : "text-muted-foreground")}
                data-testid={`studio-mode-${id}`}
              >
                {id === "git" ? <GitHubMark /> : null}
                {label}
              </button>
            ))}
          </div>
        </SheetHeader>

        <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col">
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4">
              {mode === "new" && selected && !browsing ? (
                <LanguageDetail language={selected} toolchain={toolchains.get(selected.id)} onChange={() => setBrowsing(true)} />
              ) : mode === "new" ? (
                <>
                  <div className="relative shrink-0">
                    <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
                    <Input
                      value={query}
                      onChange={(event) => setQuery(event.target.value)}
                      placeholder={`Search ${languages.length || "50+"} languages`}
                      aria-label="Search languages"
                      className="h-10 pl-9"
                    />
                  </div>
                  {!query.trim() ? (
                    <div className="-mx-4 flex shrink-0 gap-1.5 overflow-x-auto px-4 pb-1" role="tablist" aria-label="Language categories">
                      {(catalog?.categories ?? []).map((item) => (
                        <button
                          key={item.id}
                          type="button"
                          role="tab"
                          aria-selected={category === item.id}
                          onClick={() => setCategory(item.id)}
                          className={cn(
                            "shrink-0 rounded-full border px-3 py-1 text-sm",
                            category === item.id ? "border-primary bg-primary text-primary-foreground" : "border-border text-muted-foreground hover:bg-accent",
                          )}
                        >
                          {item.label}
                        </button>
                      ))}
                    </div>
                  ) : null}
                  <ul className="grid shrink-0 grid-cols-1 gap-1.5 sm:grid-cols-2" aria-label="Languages" data-testid="studio-language-list">
                    {shown.map((language) => {
                      const toolchain = toolchains.get(language.id);
                      return (
                        <li key={language.id}>
                          <button
                            type="button"
                            onClick={() => {
                              setLanguageId(language.id);
                              setBrowsing(false);
                              setError(null);
                            }}
                            aria-pressed={languageId === language.id}
                            className={cn(
                              "flex w-full items-center gap-3 rounded-lg border p-2 text-left",
                              languageId === language.id ? "border-primary bg-primary/5 ring-1 ring-primary" : "border-border hover:bg-accent/50",
                            )}
                            data-testid={`studio-language-${language.id}`}
                          >
                            <LanguageLogo language={language} />
                            <span className="min-w-0 flex-1">
                              <span className="block truncate text-sm font-medium">{language.name}</span>
                              <span className="block truncate text-xs text-muted-foreground">
                                {toolchain && !toolchain.available && toolchain.requires ? `Needs ${toolchain.requires} · ` : ""}
                                {language.blurb}
                              </span>
                            </span>
                          </button>
                        </li>
                      );
                    })}
                    {shown.length === 0 ? <li className="col-span-full py-6 text-center text-sm text-muted-foreground">No language matches “{query}”.</li> : null}
                  </ul>
                </>
              ) : (
                <div className="flex shrink-0 flex-col gap-2">
                  <label className="flex flex-col gap-1">
                    <span className="text-sm font-medium">Repository link</span>
                    <div className="relative">
                      <GitHubMark className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2" />
                      <Input
                        value={gitUrl}
                        onChange={(event) => setGitUrl(event.target.value)}
                        placeholder="https://github.com/owner/repo"
                        inputMode="url"
                        autoCapitalize="off"
                        autoCorrect="off"
                        aria-label="Repository link"
                        className="h-10 pl-9 font-mono text-sm"
                      />
                    </div>
                  </label>
                  <p className="text-xs text-muted-foreground">Public repositories clone as they are. Automa works out the language and how to run it; the assistant can help set it up and fix what's broken.</p>
                </div>
              )}

              <label className="flex shrink-0 flex-col gap-1">
                <span className="text-sm font-medium">App name</span>
                <Input
                  value={name}
                  onChange={(event) => {
                    setName(event.target.value);
                    setNameTouched(true);
                  }}
                  placeholder={mode === "git" ? "Name for your copy" : "e.g. Recipe box"}
                  aria-label="App name"
                  maxLength={80}
                  className="h-10"
                />
              </label>
              <label className="flex shrink-0 flex-col gap-1">
                <span className="flex items-center gap-1.5 text-sm font-medium">
                  <Sparkles className="size-3.5 text-primary" /> {mode === "git" ? "What should the assistant do? (optional)" : "Describe it for the AI (optional)"}
                </span>
                <Textarea
                  value={description}
                  onChange={(event) => setDescription(event.target.value)}
                  rows={3}
                  placeholder={mode === "git" ? "Set it up and fix anything that doesn't run" : "A recipe app with a search box and a database of my favorite meals"}
                  aria-label="Describe the app"
                  className="text-sm"
                />
                <span className="text-xs text-muted-foreground">The AI assistant builds the UI, the logic, and the database from this. The free models need no key.</span>
              </label>
            </div>
            {/* The reason gets its own lines above the buttons: a failed clone
                explains itself in a sentence that never fits beside them on a
                phone. It takes at most half of the room above the footer and
                scrolls past that, so on a phone held sideways the fields can
                still be reached. */}
            {error ? (
              <p className="max-h-1/2 shrink-0 overflow-y-auto border-t border-border px-4 py-2 text-sm break-words text-destructive" role="alert">
                {error}
              </p>
            ) : null}
          </div>

          <div className="flex items-center justify-between gap-2 border-t border-border p-3 pb-(--sz-calc-8) md:pb-3">
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy} data-testid="studio-create-app">
              {busy ? <LoaderCircle className="animate-spin" /> : null}
              {mode === "git" ? "Clone app" : "Create app"}
            </Button>
          </div>
        </form>
        {busy && mode === "git" ? (
          <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-4 rounded-t-xl bg-background/95 p-6 text-center" role="status" data-testid="studio-cloning">
            <Mascot pose="thinking" size="md" />
            <div className="flex items-center gap-2 text-base font-semibold">
              <GitHubMark /> Cloning {gitUrl.replace(/^https:\/\/(www\.)?github\.com\//, "").replace(/\.git$/, "")}
            </div>
            <ProgressBar label="Cloning" className="w-56" />
            <p className="max-w-xs text-sm text-muted-foreground">Downloading the code to this device. Big projects can take a minute.</p>
          </div>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}
