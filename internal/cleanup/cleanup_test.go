package cleanup

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/DnzzL/herdr-automations/internal/config"
	"github.com/DnzzL/herdr-automations/internal/herdr"
)

// ── the production adapter, against a real repo ─────────────────────

// repoWithBranches builds a repo on main plus two run branches: one that never
// committed anything, one carrying work of its own.
func repoWithBranches(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	script := [][]string{
		{"init", "-b", "main"},
		{"-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "--allow-empty", "-m", "base"},
		{"branch", "auto/did-nothing"},
		{"checkout", "-b", "auto/did-work"},
		{"-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "--allow-empty", "-m", "work"},
		{"checkout", "main"},
	}
	for _, args := range script {
		cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	return dir
}

func TestVerdict(t *testing.T) {
	repo := repoWithBranches(t)
	r := gitRepos{}
	base, err := r.DefaultBranch(repo)
	if err != nil {
		t.Fatal(err)
	}
	if base != "main" {
		t.Fatalf("expected the main fallback, got %q", base)
	}

	cases := []struct {
		name string
		wt   herdr.Worktree
		want Verdict
	}{
		{"produced nothing", herdr.Worktree{Branch: "auto/did-nothing"}, Removable},
		{"has its own commits", herdr.Worktree{Branch: "auto/did-work"}, KeptUnmerged},
		{
			// An open workspace outranks everything: it means nobody has read
			// the run yet, whatever git thinks of the branch.
			"still open",
			herdr.Worktree{Branch: "auto/did-nothing", OpenWorkspaceID: "w42"},
			KeptOpen,
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := verdict(r, repo, c.wt, base); got != c.want {
				t.Fatalf("got %q, want %q", got, c.want)
			}
		})
	}
}

// ── the plan, against a fake ────────────────────────────────────────

// fakeRepos answers for whatever worktrees the test declares, with no repo on
// disk. merged names the branches git would call ancestors of the default one.
type fakeRepos struct {
	worktrees map[string][]herdr.Worktree
	merged    map[string]bool
	baseErr   error
	listErr   error
	removeErr map[string]error

	removed []string
	visits  int
}

func (f *fakeRepos) Worktrees(repo string) ([]herdr.Worktree, error) {
	f.visits++
	if f.listErr != nil {
		return nil, f.listErr
	}
	return f.worktrees[repo], nil
}

func (f *fakeRepos) DefaultBranch(string) (string, error) {
	if f.baseErr != nil {
		return "", f.baseErr
	}
	return "main", nil
}

func (f *fakeRepos) Merged(_, branch, _ string) bool { return f.merged[branch] }

func (f *fakeRepos) Remove(c Candidate) error {
	if err := f.removeErr[c.Branch]; err != nil {
		return err
	}
	f.removed = append(f.removed, c.Branch)
	return nil
}

func cfgOf(repos ...string) *config.Config {
	cfg := &config.Config{}
	for i, r := range repos {
		cfg.Automations = append(cfg.Automations,
			config.Automation{Name: string(rune('a' + i)), Repo: r})
	}
	return cfg
}

func TestScanSortsWorktreesIntoRemovableAndKept(t *testing.T) {
	r := &fakeRepos{
		worktrees: map[string][]herdr.Worktree{"/repo": {
			{Branch: "main", Path: "/repo"},
			{Branch: "auto/landed", Path: "/wt/1"},
			{Branch: "auto/open", Path: "/wt/2", OpenWorkspaceID: "w1"},
			{Branch: "auto/unmerged", Path: "/wt/3"},
			{Branch: "feature/mine", Path: "/wt/4"},
		}},
		merged: map[string]bool{"auto/landed": true},
	}

	plan, err := scan(cfgOf("/repo"), r)
	if err != nil {
		t.Fatal(err)
	}
	if len(plan.Removable) != 1 || plan.Removable[0].Branch != "auto/landed" {
		t.Fatalf("removable = %+v, want just auto/landed", plan.Removable)
	}
	if len(plan.Kept) != 2 {
		t.Fatalf("kept = %+v, want the open one and the unmerged one", plan.Kept)
	}
	// The source checkout and somebody's own feature branch are never ours.
	for _, c := range plan.All() {
		if !strings.HasPrefix(c.Branch, BranchPrefix) {
			t.Errorf("%s is not a run worktree and must be left alone", c.Branch)
		}
	}
}

func TestScanVisitsARepoOnceEvenWhenAutomationsShareIt(t *testing.T) {
	r := &fakeRepos{worktrees: map[string][]herdr.Worktree{"/repo": nil}}
	if _, err := scan(cfgOf("/repo", "/repo", "/repo"), r); err != nil {
		t.Fatal(err)
	}
	if r.visits != 1 {
		t.Fatalf("visited %d times, want 1", r.visits)
	}
}

func TestScanFailsLoudlyWhenItCannotTellWhichBranchIsDefault(t *testing.T) {
	// Guessing here would classify unmerged work as removable.
	r := &fakeRepos{
		worktrees: map[string][]herdr.Worktree{"/repo": {{Branch: "auto/x"}}},
		baseErr:   errors.New("cannot tell which branch is the default one"),
	}
	if _, err := scan(cfgOf("/repo"), r); err == nil {
		t.Fatal("want an error rather than a guess")
	}
}

func TestSummaryTellsAnEmptyBoardApartFromOneWithNothingToRemove(t *testing.T) {
	// The distinction the board used to lose: "nothing to remove" reads as "no
	// run worktrees exist", and sends you hunting for worktrees that are right
	// there, held back for a reason.
	empty := Plan{}
	if got := empty.Summary(); got != "no run worktrees" {
		t.Errorf("empty summary = %q", got)
	}

	held := Plan{Kept: []Candidate{
		{Branch: "auto/a", Verdict: KeptOpen},
		{Branch: "auto/b", Verdict: KeptOpen},
		{Branch: "auto/c", Verdict: KeptUnmerged},
	}}
	got := held.Summary()
	if !strings.HasPrefix(got, "nothing to remove: ") {
		t.Fatalf("summary = %q", got)
	}
	if !strings.Contains(got, "2 workspace still open") ||
		!strings.Contains(got, "1 commits not in the default branch") {
		t.Errorf("summary = %q, want it to name what is being held and why", got)
	}
}

func TestSummaryCountsEverythingWhenSomethingCanGo(t *testing.T) {
	plan := Plan{
		Removable: []Candidate{{Branch: "auto/a", Verdict: Removable}},
		Kept:      []Candidate{{Branch: "auto/b", Verdict: KeptOpen}},
	}
	got := plan.Summary()
	if !strings.HasPrefix(got, "2 run worktrees: ") {
		t.Fatalf("summary = %q", got)
	}
	if !strings.Contains(got, "1 merged") {
		t.Errorf("summary = %q, want the removable ones named", got)
	}
}

func TestApplyRemovesOnlyWhatThePlanSaidItWould(t *testing.T) {
	r := &fakeRepos{
		worktrees: map[string][]herdr.Worktree{"/repo": {
			{Branch: "auto/landed", Path: "/wt/1"},
			{Branch: "auto/open", Path: "/wt/2", OpenWorkspaceID: "w1"},
		}},
		merged: map[string]bool{"auto/landed": true},
	}
	plan, err := scan(cfgOf("/repo"), r)
	if err != nil {
		t.Fatal(err)
	}

	var announced []string
	removed, err := plan.Apply(func(c Candidate) { announced = append(announced, c.Branch) })
	if err != nil {
		t.Fatal(err)
	}
	if removed != 1 || len(r.removed) != 1 || r.removed[0] != "auto/landed" {
		t.Fatalf("removed %v, want just auto/landed", r.removed)
	}
	if len(announced) != 1 {
		t.Errorf("announced %v, want each removal reported once", announced)
	}
}

func TestApplyStopsAtTheFirstRefusal(t *testing.T) {
	// git declining a dirty checkout means the plan was wrong about something.
	// Ploughing on would turn one readable refusal into a tally.
	r := &fakeRepos{
		worktrees: map[string][]herdr.Worktree{"/repo": {
			{Branch: "auto/a", Path: "/wt/a"},
			{Branch: "auto/b", Path: "/wt/b"},
			{Branch: "auto/c", Path: "/wt/c"},
		}},
		merged:    map[string]bool{"auto/a": true, "auto/b": true, "auto/c": true},
		removeErr: map[string]error{"auto/b": errors.New("worktree contains modified files")},
	}
	plan, err := scan(cfgOf("/repo"), r)
	if err != nil {
		t.Fatal(err)
	}

	removed, err := plan.Apply(nil)
	if err == nil {
		t.Fatal("want the refusal returned")
	}
	if removed != 1 {
		t.Errorf("removed = %d, want the one that went before the refusal", removed)
	}
	if len(r.removed) != 1 {
		t.Errorf("removed %v, want it to have stopped", r.removed)
	}
}

// ── the hc adapter ──────────────────────────────────────────────────

// dirtyFake adds what hcRepos knows and gitRepos doesn't: uncommitted work.
type dirtyFake struct {
	fakeRepos
	dirty map[string]bool
}

func (f *dirtyFake) Dirty(path string) bool { return f.dirty[path] }

func TestScanKeepsDirtyWorktreesWhenTheAdapterCanTell(t *testing.T) {
	r := &dirtyFake{
		fakeRepos: fakeRepos{
			worktrees: map[string][]herdr.Worktree{"/repo": {
				{Branch: "auto/clean", Path: "/wt/1"},
				{Branch: "auto/dirty", Path: "/wt/2"},
			}},
			merged: map[string]bool{"auto/clean": true, "auto/dirty": true},
		},
		dirty: map[string]bool{"/wt/2": true},
	}
	plan, err := scan(cfgOf("/repo"), r)
	if err != nil {
		t.Fatal(err)
	}
	if len(plan.Removable) != 1 || plan.Removable[0].Branch != "auto/clean" {
		t.Fatalf("removable = %+v, want just auto/clean", plan.Removable)
	}
	if len(plan.Kept) != 1 || plan.Kept[0].Verdict != KeptDirty {
		t.Fatalf("kept = %+v, want auto/dirty kept as %q", plan.Kept, KeptDirty)
	}
}

func TestReposForFollowsTheBackendRunsActuallyUse(t *testing.T) {
	cases := []struct {
		name     string
		resolved config.Backend
		wantHC   bool
	}{
		{"hc", config.BackendHC, true},
		{"auto settled to hc (desktop app answering)", config.BackendHC, true},
		{"auto settled to herdr", config.BackendHerdr, false},
		{"herdr", config.BackendHerdr, false},
	}
	defer func(f func(config.Backend) config.Backend) { resolveBackend = f }(resolveBackend)
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			resolveBackend = func(config.Backend) config.Backend { return c.resolved }
			_, isHC := reposFor(&config.Config{}).(hcRepos)
			if isHC != c.wantHC {
				t.Fatalf("hcRepos = %v, want %v", isHC, c.wantHC)
			}
		})
	}
}

func TestReposForGoesThroughHostResolve(t *testing.T) {
	// Windows has no Herdr TUI: Effective() is hc whatever the file says.
	if runtime.GOOS == "windows" {
		if _, ok := reposFor(&config.Config{Backend: config.BackendHerdr}).(hcRepos); !ok {
			t.Error("windows must use hcRepos")
		}
		return
	}
	if _, ok := reposFor(&config.Config{Backend: config.BackendHerdr}).(gitRepos); !ok {
		t.Error("backend herdr must keep gitRepos")
	}
	if _, ok := reposFor(&config.Config{Backend: config.BackendHC}).(hcRepos); !ok {
		t.Error("backend hc must use hcRepos")
	}
}

func TestHCScanFailsAndRemovesNothingWhenHCCannotAnswer(t *testing.T) {
	// Not knowing which spaces are open must never read as "none are".
	r := hcRepos{live: func() ([]string, error) { return nil, errors.New("hc: not running") }}
	plan, err := scan(cfgOf("/repo"), r)
	if err == nil {
		t.Fatal("want an error")
	}
	if !plan.Empty() {
		t.Fatalf("plan = %+v, want nothing", plan)
	}
}

func TestPathInside(t *testing.T) {
	cases := []struct {
		name          string
		root, p       string
		windows, want bool
	}{
		{"same", "/wt/a", "/wt/a", false, true},
		{"nested", "/wt/a", "/wt/a/src/x", false, true},
		{"sibling with shared prefix", "/wt/a", "/wt/ab", false, false},
		{"unix is case sensitive", "/wt/a", "/wt/A/x", false, false},
		{"trailing slash", "/wt/a/", "/wt/a/x", false, true},
		{"windows separators", `C:\wt\a`, `C:\wt\a\src`, true, true},
		{"windows mixed separators", `C:/wt/a`, `C:\wt\a\src`, true, true},
		{"windows case", `C:\Wt\A`, `c:\wt\a\src`, true, true},
		{"windows sibling", `C:\wt\a`, `C:\wt\ab`, true, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := pathInside(c.root, c.p, c.windows); got != c.want {
				t.Fatalf("pathInside(%q, %q, %v) = %v", c.root, c.p, c.windows, got)
			}
		})
	}
}

func TestParsePorcelain(t *testing.T) {
	out := "worktree /repo\nHEAD abc\nbranch refs/heads/main\n\n" +
		"worktree /wt/1\r\nHEAD def\r\nbranch refs/heads/auto/x\r\n\r\n" +
		"worktree /wt/2\nHEAD ghi\ndetached\n"
	got := parsePorcelain(out)
	if len(got) != 3 || got[1].Branch != "auto/x" || got[1].Path != filepath.FromSlash("/wt/1") ||
		got[2].Branch != "" || got[0].IsLinkedWorktree || !got[1].IsLinkedWorktree {
		t.Fatalf("got %+v", got)
	}
}

// hcRepo builds the issue's table in a real repo: one worktree per case.
func hcRepo(t *testing.T) (repo string, wt map[string]string) {
	t.Helper()
	repo = t.TempDir()
	g := func(dir string, args ...string) {
		t.Helper()
		a := append([]string{"-C", dir, "-c", "user.email=t@example.com", "-c", "user.name=t"}, args...)
		if out, err := exec.Command("git", a...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	g(repo, "init", "-b", "main")
	g(repo, "commit", "--allow-empty", "-m", "base")
	wt = map[string]string{}
	for _, b := range []string{"auto/t-1", "auto/t-2", "auto/t-3", "auto/t-4", "auto/t-5", "feat/x"} {
		dir := t.TempDir()
		g(repo, "worktree", "add", "-b", b, dir)
		wt[b] = dir
	}
	if err := os.WriteFile(filepath.Join(wt["auto/t-2"], "new.txt"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	g(wt["auto/t-3"], "commit", "--allow-empty", "-m", "only here")
	g(wt["auto/t-5"], "commit", "--allow-empty", "-m", "shared")
	g(repo, "branch", "other", "auto/t-5")
	return repo, wt
}

func TestHCClassifiesTheIssueTable(t *testing.T) {
	repo, wt := hcRepo(t)
	sub := filepath.Join(wt["auto/t-4"], "sub", "dir")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	r := hcRepos{live: func() ([]string, error) { return []string{sub}, nil }}
	plan, err := scan(cfgOf(repo), r)
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]Verdict{}
	for _, c := range plan.All() {
		got[c.Branch] = c.Verdict
	}
	want := map[string]Verdict{
		"auto/t-1": Removable,
		"auto/t-5": Removable,
		"auto/t-2": KeptDirty,
		"auto/t-3": KeptUnique,
		"auto/t-4": KeptOpen,
	}
	if len(got) != len(want) { // feat/x must not appear
		t.Fatalf("got %v, want %v", got, want)
	}
	for b, v := range want {
		if got[b] != v {
			t.Errorf("%s: got %q, want %q", b, got[b], v)
		}
	}

	removed, err := plan.Apply(nil)
	if err != nil || removed != 2 {
		t.Fatalf("removed %d, err %v", removed, err)
	}
	// Removed with their branches; "other" and the non-run branch survive.
	branches, _ := exec.Command("git", "-C", repo, "branch", "--format=%(refname:short)").Output()
	have := string(branches)
	for _, b := range []string{"auto/t-1", "auto/t-5"} {
		if strings.Contains(have, b+"\n") {
			t.Errorf("%s should be gone:\n%s", b, have)
		}
	}
	for _, b := range []string{"other", "feat/x", "auto/t-2", "auto/t-3", "auto/t-4"} {
		if !strings.Contains(have, b+"\n") {
			t.Errorf("%s should remain:\n%s", b, have)
		}
	}
}

func TestHCOpenWorktreeSeenThroughAnotherSpelling(t *testing.T) {
	// hc may report a folder in a form git does not print (8.3 names, links).
	repo, wt := hcRepo(t)
	link := filepath.Join(t.TempDir(), "link")
	if err := os.Symlink(wt["auto/t-4"], link); err != nil {
		t.Skip("cannot symlink here:", err)
	}
	r := hcRepos{live: func() ([]string, error) { return []string{link}, nil }}
	plan, err := scan(cfgOf(repo), r)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range plan.Kept {
		if c.Branch == "auto/t-4" && c.Verdict == KeptOpen {
			return
		}
	}
	t.Fatalf("auto/t-4 must be kept open, plan = %+v", plan)
}

func TestHCKeepsAWorktreeWhoseLiveCwdNoLongerExists(t *testing.T) {
	// A terminal's folder deleted under it must not make its worktree look closed.
	repo, wt := hcRepo(t)
	gone := filepath.Join(wt["auto/t-1"], "deleted", "dir")
	r := hcRepos{live: func() ([]string, error) { return []string{gone}, nil }}
	plan, err := scan(cfgOf(repo), r)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range plan.Removable {
		if c.Branch == "auto/t-1" {
			t.Fatalf("auto/t-1 has a live terminal inside it, plan = %+v", plan)
		}
	}
}

func TestHCKeepsAPushedButUnmergedBranch(t *testing.T) {
	// origin/auto/t-3 holds the branch's own commit; that is not "landed".
	repo, _ := hcRepo(t)
	remote := t.TempDir()
	for _, c := range [][]string{
		{"-C", remote, "init", "--bare", "-b", "main"},
		{"-C", repo, "remote", "add", "origin", remote},
		{"-C", repo, "push", "origin", "auto/t-3"},
	} {
		if out, err := exec.Command("git", c...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", c, err, out)
		}
	}
	plan, err := scan(cfgOf(repo), hcRepos{live: func() ([]string, error) { return nil, nil }})
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range plan.Kept {
		if c.Branch == "auto/t-3" && c.Verdict == KeptUnique {
			return
		}
	}
	t.Fatalf("auto/t-3 must be kept, plan = %+v", plan)
}
