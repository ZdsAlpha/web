package web

import (
	"encoding/hex"
	"io/fs"
	"net/http"
	"path"
	"strings"
	"time"
)

const (
	imgen40WorkerPath  = "/static/js/imgen40-worker.js"
	imgen40ModelFile   = "models/imgen40/generator_fp16.onnx"
	storyWorkerPath    = "/static/js/story-playground-worker.js"
	storyModelFile     = "models/story-playground/model_fp16.onnx"
	storyTokenizerFile = "models/story-playground/tokenizer.json"
)

type demoAsset struct {
	url     string
	version string
	bytes   int64
}

func (a demoAsset) versionedURL() string {
	if a.version == "" {
		return ""
	}
	return a.url + "?v=" + a.version
}

func loadDemoAsset(staticFS fs.FS, name string) demoAsset {
	asset := demoAsset{url: "/static/" + name}
	file, err := fs.Stat(staticFS, name)
	if err != nil || !file.Mode().IsRegular() || file.Size() == 0 {
		return asset
	}
	manifest, err := fs.ReadFile(staticFS, path.Join(path.Dir(name), "SHA256SUMS"))
	if err != nil {
		return asset
	}
	for line := range strings.SplitSeq(string(manifest), "\n") {
		fields := strings.Fields(line)
		if len(fields) != 2 || len(fields[0]) != 64 || fields[1] != "static/"+name {
			continue
		}
		if _, err := hex.DecodeString(fields[0]); err == nil {
			asset.version = fields[0][:12]
			asset.bytes = file.Size()
			break
		}
	}
	return asset
}

func (a demoAsset) register(mux *http.ServeMux, static http.Handler, longDownload bool) {
	mux.HandleFunc("GET "+a.url, func(w http.ResponseWriter, r *http.Request) {
		if requested := r.URL.Query().Get("v"); requested != "" {
			if requested != a.version {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		}
		if longDownload {
			_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(5 * time.Minute))
		}
		static.ServeHTTP(w, r)
	})
}

func demoAllowsWASM(path string) bool {
	switch path {
	case imgen40WorkerPath, storyWorkerPath:
		return true
	default:
		return false
	}
}
