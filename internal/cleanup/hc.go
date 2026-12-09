package cleanup

import (
	"fmt"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/DnzzL/herdr-automations/internal/hc"
	"github.com/DnzzL/herdr-automations/internal/herdr"
)

// hcRepos is the adapter for the desktop app (backend: hc). The app's spaces
// live in herdr-core, so "still open" means a live hc terminal whose folder is
// inside the worktree: closing the run's space in the app ends its terminals.
//
// "Removable" is also stricter than gitRepos': a dirty worktree is kept, and no
// commit on the run branch may be missing from every other branch and remote.
// A run that committed nothing passes whatever the default branch is called.
//
// Adapted from the contributor fork by 3leg0ocat (issue #36).
type hcRepos struct {
	// live answers which folders hold a live terminal; hc itself when nil.
	live func() ([]string, error)
}

func (r hcRepos) liveFolders() ([]string, error) {
	if r.live != nil {
		return r.live()
	}
	return hc.Client{}.LiveCwds()
}

func (r hcRepos) Worktrees(repo string) ([]herdr.Worktree, error) {
	live, err := r.liveFolders()
	if err != nil {
		// Not knowing which spaces are open must never read as "none are".
		return nil, fmt.Errorf("asking herdr-core which terminals are live: %w", err)
	}
	out, err := output(repo, "worktree", "list", "--porcelain")
	if err != nil {
		return nil, err
	}
	list := parsePorcelain(out)
	// hc and git may print the same folder differently (Windows 8.3 short
	// names, symlinks); resolve both sides, or an open space reads as closed.
	for i := range list {
		root := resolved(list[i].Path)
		for _, d := range live {
			// Fail closed: a match in either spelling keeps the worktree.
			if pathInside(root, resolved(d), hostIsCaseFolding()) ||
				pathInside(list[i].Path, d, hostIsCaseFolding()) {
				list[i].OpenWorkspaceID = "live terminal"
				break
			}
		}
	}
	return list, nil
}

// DefaultBranch is not needed: Merged asks about every branch at once.
func (hcRepos) DefaultBranch(string) (string, error) { return "", nil }

func (hcRepos) unmergedVerdict() Verdict { return KeptUnique }

func (hcRepos) Merged(repo, branch, _ string) bool { return uniqueCommits(repo, branch) == 0 }

// Dirty is true when git reports changes, or cannot say.
func (hcRepos) Dirty(path string) bool {
	out, err := output(path, "status", "--porcelain")
	return err != nil || out != ""
}

// Remove drops the checkout, never forced, so git still refuses a dirty one.
// The branch goes with -D: -d asks about the current HEAD only, and Merged has
// already shown that every commit on it is held elsewhere. It is checked again
// here, in case the agent was started again in the meantime.
func (hcRepos) Remove(c Candidate) error {
	if err := git(c.Repo, "worktree", "remove", c.Path); err != nil {
		return fmt.Errorf("%s: %w", c.Branch, err)
	}
	if uniqueCommits(c.Repo, c.Branch) != 0 {
		return fmt.Errorf("%s: checkout removed, branch kept: it has commits found nowhere else", c.Branch)
	}
	if err := git(c.Repo, "branch", "-D", c.Branch); err != nil {
		return fmt.Errorf("%s: checkout removed, branch kept: %w", c.Branch, err)
	}
	return nil
}

// uniqueCommits counts the commits on branch that no other branch or remote
// has; -1 when git cannot say. The branch's own remote copy does not count: a
// pushed run branch with an open PR has landed nowhere yet.
func uniqueCommits(repo, branch string) int {
	// --exclude takes the name as --branches sees it, without refs/heads/.
	out, err := output(repo, "rev-list", "--count", "refs/heads/"+branch, "--not",
		"--exclude="+branch, "--branches", "--exclude=*/"+branch, "--remotes")
	if err != nil {
		return -1
	}
	var n int
	if _, err := fmt.Sscan(out, &n); err != nil {
		return -1
	}
	return n
}

// parsePorcelain reads `git worktree list --porcelain`: blank-line separated
// records of "worktree <path>" and "branch refs/heads/<name>".
func parsePorcelain(out string) []herdr.Worktree {
	var list []herdr.Worktree
	var cur *herdr.Worktree
	for _, line := range strings.Split(strings.ReplaceAll(out, "\r\n", "\n"), "\n") {
		switch {
		case strings.HasPrefix(line, "worktree "):
			list = append(list, herdr.Worktree{Path: filepath.FromSlash(strings.TrimPrefix(line, "worktree "))})
			cur = &list[len(list)-1]
		case strings.HasPrefix(line, "branch ") && cur != nil:
			cur.Branch = strings.TrimPrefix(strings.TrimPrefix(line, "branch "), "refs/heads/")
		}
	}
	for i := range list {
		list[i].IsLinkedWorktree = i > 0
	}
	return list
}

// resolved is p with symlinks and short names expanded. A path that no longer
// exists is resolved through its nearest existing parent, so it still lands in
// the same spelling as the worktree it sits in.
func resolved(p string) string {
	rest := ""
	for cur := p; ; {
		if r, err := filepath.EvalSymlinks(cur); err == nil {
			return filepath.Join(r, rest)
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return p
		}
		rest = filepath.Join(filepath.Base(cur), rest)
		cur = parent
	}
}

func hostIsCaseFolding() bool { return runtime.GOOS == "windows" || runtime.GOOS == "darwin" }

// pathInside reports whether p is root or below it. caseFold is for hosts
// whose filesystems ignore case; both separators count as one, since hc and
// git do not agree on which to print on Windows.
func pathInside(root, p string, caseFold bool) bool {
	norm := func(s string) string {
		s = strings.TrimRight(strings.ReplaceAll(s, `\`, "/"), "/")
		if caseFold {
			s = strings.ToLower(s)
		}
		return s
	}
	root, p = norm(root), norm(p)
	return p == root || strings.HasPrefix(p, root+"/")
}
