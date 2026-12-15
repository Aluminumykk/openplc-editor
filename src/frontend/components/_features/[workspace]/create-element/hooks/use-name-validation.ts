import { i18n } from '../../../../../locales/i18n'
import { isLegalIdentifier } from '../../../../../utils/keywords'

/**
 * Custom validation function for POU and data type names.
 * Validates against IEC 61131-3 naming rules.
 *
 * @param value - The name to validate
 * @returns true if valid, or error message string if invalid
 */
export const validatePouOrDataTypeName = (value: string): true | string => {
  // Check if empty
  if (!value || value.trim() === '') {
    return i18n.t('workspace:createElement.validation.empty')
  }

  // Check minimum length
  if (value.length < 3) {
    return i18n.t('workspace:createElement.validation.minLength')
  }

  // Check against IEC 61131-3 rules
  const [isValid, reason] = isLegalIdentifier(value)
  if (!isValid) {
    return i18n.t('workspace:createElement.validation.invalid', { reason })
  }

  return true
}
