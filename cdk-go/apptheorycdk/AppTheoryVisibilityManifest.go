package apptheorycdk

// The published SSM manifest: the preview minus `notMatchedNow`.
type AppTheoryVisibilityManifest struct {
	// The app instance id the manifest's entries belong to.
	App *string `field:"required" json:"app" yaml:"app"`
	// The selectors, as the statement of what future sources will match.
	Future *AppTheoryVisibilityRules `field:"required" json:"future" yaml:"future"`
	// Current synthesized sources the rules share.
	MatchedNow *[]*string `field:"required" json:"matchedNow" yaml:"matchedNow"`
	// The namespace the manifest's entries belong to.
	//
	// This is the tenant attribution. A hosted deployment (contract section 1,
	// r5) is placed on a tenant's behalf under that tenant's namespace, in a
	// pooled account where another tenant may run the same app and stage; the
	// parameter path carries only `{app}/{stage}`, so the namespace is what tells
	// a reader whose sources it was handed. The platform default is the reserved
	// namespace `theorycloud`.
	Namespace *string `field:"required" json:"namespace" yaml:"namespace"`
	// First 12 hex characters of the canonical rules hash.
	RuleVersion *string `field:"required" json:"ruleVersion" yaml:"ruleVersion"`
	// The stage id the manifest's entries belong to.
	Stage *string `field:"required" json:"stage" yaml:"stage"`
}
