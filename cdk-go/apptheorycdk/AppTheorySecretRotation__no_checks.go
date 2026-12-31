//go:build no_runtime_type_checking

package apptheorycdk

// Building without runtime type checking enabled, so all the below just return nil

func validateAppTheorySecretRotation_IsConstructParameters(x interface{}) error {
	return nil
}

func validateNewAppTheorySecretRotationParameters(scope constructs.Construct, id *string, props *AppTheorySecretRotationProps) error {
	return nil
}
