package apptheory

import "strings"

type CORSConfig struct {
	AllowedOrigins   []string
	AllowCredentials bool
	AllowHeaders     []string

	// AllowMethods is the exact set of HTTP methods the runtime's CORS
	// preflight answer declares in Access-Control-Allow-Methods.
	//
	// The runtime never echoes Access-Control-Request-Method: the preflight
	// answer is the declared set, so a method the stage did not name is not
	// admitted. It fails closed when no method is declared — an omitted
	// (nil) and an explicit empty set behave identically and answer no method
	// at all (no Access-Control-Allow-Methods header), rather than falling
	// back to an echo of whatever the caller asked for.
	AllowMethods []string
}

func WithCORS(config CORSConfig) Option {
	return func(app *App) {
		app.cors = normalizeCORSConfig(config)
	}
}

func normalizeCORSConfig(in CORSConfig) CORSConfig {
	cfg := CORSConfig{
		AllowedOrigins:   nil,
		AllowCredentials: in.AllowCredentials,
		AllowHeaders:     nil,
		AllowMethods:     nil,
	}

	if in.AllowedOrigins != nil {
		cfg.AllowedOrigins = make([]string, 0, len(in.AllowedOrigins))
		for _, origin := range in.AllowedOrigins {
			trimmed := strings.TrimSpace(origin)
			if trimmed == "" {
				continue
			}
			if trimmed == "*" {
				cfg.AllowedOrigins = []string{"*"}
				break
			}
			cfg.AllowedOrigins = append(cfg.AllowedOrigins, trimmed)
		}
	}

	if in.AllowHeaders != nil {
		cfg.AllowHeaders = make([]string, 0, len(in.AllowHeaders))
		for _, header := range in.AllowHeaders {
			trimmed := strings.TrimSpace(header)
			if trimmed == "" {
				continue
			}
			cfg.AllowHeaders = append(cfg.AllowHeaders, trimmed)
		}
	}

	if in.AllowMethods != nil {
		cfg.AllowMethods = make([]string, 0, len(in.AllowMethods))
		seen := make(map[string]struct{}, len(in.AllowMethods))
		for _, method := range in.AllowMethods {
			normalized := strings.ToUpper(strings.TrimSpace(method))
			if normalized == "" {
				continue
			}
			if _, ok := seen[normalized]; ok {
				continue
			}
			seen[normalized] = struct{}{}
			cfg.AllowMethods = append(cfg.AllowMethods, normalized)
		}
	}

	return cfg
}

func corsOriginAllowed(origin string, cfg CORSConfig) bool {
	origin = strings.TrimSpace(origin)
	if origin == "" {
		return false
	}
	if cfg.AllowedOrigins == nil {
		return !cfg.AllowCredentials
	}
	if len(cfg.AllowedOrigins) == 0 {
		return false
	}
	for _, allowed := range cfg.AllowedOrigins {
		if allowed == "*" || allowed == origin {
			return true
		}
	}
	return false
}

func corsAllowHeadersValue(cfg CORSConfig) string {
	if len(cfg.AllowHeaders) > 0 {
		return strings.Join(cfg.AllowHeaders, ", ")
	}
	if cfg.AllowCredentials {
		return "Content-Type, Authorization"
	}
	return ""
}

// corsAllowMethodsValue returns the exact declared method set for the preflight
// answer, or "" when the stage declared no method. It never consults the
// requested method: an undeclared method is not admitted.
func corsAllowMethodsValue(cfg CORSConfig) string {
	if len(cfg.AllowMethods) == 0 {
		return ""
	}
	return strings.Join(cfg.AllowMethods, ", ")
}
