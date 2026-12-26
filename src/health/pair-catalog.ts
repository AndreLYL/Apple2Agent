// Build 7 catalog. Count *all* types in a mixed file, including those
// outside the grant. Only explicitly projected keys can enter the index.
export const archiveKeys = new Map<string, string>([
  [
    "HKCategoryTypeIdentifierAudioExposureEvent",
    "EnvironmentalAudioExposureEvent",
  ],
  ["HKWorkoutTypeIdentifier", "Workout"],
  ["HKWorkoutRouteTypeIdentifier", "WorkoutRoute"],
  ["HKDataTypeIdentifierHeartbeatSeries", "HeartbeatSeries"],
  ["HKDataTypeIdentifierElectrocardiogram", "Electrocardiogram"],
  ["HKDataTypeIdentifierAudiogram", "AudiogramSample"],
  ["HKActivitySummaryTypeIdentifier", "ActivitySummary"],
  ["HKDataTypeStateOfMind", "StateOfMind"],
  ["HKScoredAssessmentTypeIdentifierGAD7", "GAD7"],
  ["HKScoredAssessmentTypeIdentifierPHQ9", "PHQ9"],
  ["HKDataTypeUserAnnotatedMedicationConcept", "UserAnnotatedMedication"],
  [
    "HKMedicationDoseEventTypeIdentifierMedicationDoseEvent",
    "MedicationDoseEvent",
  ],
  ["HKVisionPrescriptionTypeIdentifier", "VisionPrescription"],
  ["HKDocumentTypeIdentifierCDA", "CDA"],
]);
function add(prefix: string, names: string) {
  for (const key of names.trim().split(/\s+/))
    archiveKeys.set(prefix + key, key);
}
add(
  "HKQuantityTypeIdentifier",
  `
  AppleSleepingWristTemperature BodyFatPercentage BodyMass BodyMassIndex
  ElectrodermalActivity Height LeanBodyMass WaistCircumference ActiveEnergyBurned
  AppleExerciseTime AppleMoveTime AppleStandTime BasalEnergyBurned
  CrossCountrySkiingSpeed CyclingCadence CyclingFunctionalThresholdPower
  CyclingPower CyclingSpeed DistanceCrossCountrySkiing DistanceCycling
  DistanceDownhillSnowSports DistancePaddleSports DistanceRowing
  DistanceSkatingSports DistanceSwimming DistanceWalkingRunning DistanceWheelchair
  EstimatedWorkoutEffortScore FlightsClimbed NikeFuel PaddleSportsSpeed
  PhysicalEffort PushCount RowingSpeed RunningPower RunningSpeed StepCount
  SwimmingStrokeCount UnderwaterDepth WorkoutEffortScore
  EnvironmentalAudioExposure EnvironmentalSoundReduction HeadphoneAudioExposure
  AtrialFibrillationBurden HeartRate HeartRateRecoveryOneMinute
  HeartRateVariabilityRMSSD HeartRateVariabilitySDNN PeripheralPerfusionIndex
  RestingHeartRate VO2Max WalkingHeartRateAverage AppleWalkingSteadiness
  RunningGroundContactTime RunningStrideLength RunningVerticalOscillation
  SixMinuteWalkTestDistance StairAscentSpeed StairDescentSpeed
  WalkingAsymmetryPercentage WalkingDoubleSupportPercentage WalkingSpeed
  WalkingStepLength DietaryBiotin DietaryCaffeine DietaryCalcium
  DietaryCarbohydrates DietaryChloride DietaryCholesterol DietaryChromium
  DietaryCopper DietaryEnergyConsumed DietaryFatMonounsaturated
  DietaryFatPolyunsaturated DietaryFatSaturated DietaryFatTotal DietaryFiber
  DietaryFolate DietaryIodine DietaryIron DietaryMagnesium DietaryManganese
  DietaryMolybdenum DietaryNiacin DietaryPantothenicAcid DietaryPhosphorus
  DietaryPotassium DietaryProtein DietaryRiboflavin DietarySelenium DietarySodium
  DietarySugar DietaryThiamin DietaryVitaminA DietaryVitaminB12 DietaryVitaminB6
  DietaryVitaminC DietaryVitaminD DietaryVitaminE DietaryVitaminK DietaryWater
  DietaryZinc BloodAlcoholContent BloodPressureDiastolic BloodPressureSystolic
  InsulinDelivery NumberOfAlcoholicBeverages NumberOfTimesFallen TimeInDaylight
  UVExposure WaterTemperature BasalBodyTemperature
  AppleSleepingBreathingDisturbances ForcedExpiratoryVolume1 ForcedVitalCapacity
  InhalerUsage OxygenSaturation PeakExpiratoryFlowRate RespiratoryRate
  BloodGlucose BodyTemperature
`,
);
add(
  "HKCategoryTypeIdentifier",
  `
  AppleStandHour HeadphoneAudioExposureEvent HighHeartRateEvent HypertensionEvent
  IrregularHeartRhythmEvent LowCardioFitnessEvent LowHeartRateEvent MindfulSession
  AppleWalkingSteadinessEvent HandwashingEvent ToothbrushingEvent
  BleedingAfterMenopause BleedingAfterPregnancy BleedingDuringPregnancy
  CervicalMucusQuality Contraceptive InfrequentMenstrualCycles
  IntermenstrualBleeding IrregularMenstrualCycles Lactation MenopausalState
  MenstrualFlow OvulationTestResult PersistentIntermenstrualBleeding Pregnancy
  PregnancyTestResult ProgesteroneTestResult ProlongedMenstrualPeriods
  SexualActivity SleepApneaEvent SleepAnalysis AbdominalCramps Acne
  AppetiteChanges BladderIncontinence Bloating BreastPain ChestTightnessOrPain
  Chills Constipation Coughing Diarrhea Dizziness DrySkin Fainting Fatigue Fever
  GeneralizedBodyAche HairLoss Headache Heartburn HotFlashes LossOfSmell
  LossOfTaste LowerBackPain MemoryLapse MoodChanges Nausea NightSweats PelvicPain
  RapidPoundingOrFlutteringHeartbeat RunnyNose ShortnessOfBreath SinusCongestion
  SkippedHeartbeat SleepChanges SoreThroat VaginalDryness Vomiting Wheezing
`,
);
add(
  "HKCharacteristicTypeIdentifier",
  `
  ActivityMoveMode BiologicalSex BloodType DateOfBirth FitzpatrickSkinType
  WheelchairUse
`,
);
add(
  "HKCorrelationTypeIdentifier",
  `
  BloodPressure Food
`,
);
add(
  "HKClinicalTypeIdentifier",
  `
  AllergyRecord ClinicalNoteRecord ConditionRecord ImmunizationRecord
  LabResultRecord MedicationRecord ProcedureRecord VitalSignRecord CoverageRecord
`,
);
