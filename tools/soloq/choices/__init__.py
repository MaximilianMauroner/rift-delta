"""Greenfield Coach Choice Transfer (C1), Hierarchical DR Logit-Offset Engine (C3), and Survival-Aware Build Paths."""

from .build_paths import (
    BuildPathObservation,
    SurvivalAwareBuildPathEvaluator,
    compare_build_paths,
    first_differing_slot,
)
from .choice_engine import (
    ChoiceContext,
    ChoiceDecisionRecord,
    HierarchicalChoiceEngine,
    evaluate_hidden_champion_transfer,
    run_lead_bias_diagnostic,
    run_random_item_placebo,
)
from .entity_encoder import JointKitEntityEncoder
from .kit_features import (
    CHAMPION_KIT_FEATURE_NAMES,
    COMPATIBILITY_FEATURE_NAMES,
    ITEM_STAT_FEATURE_NAMES,
    ChampionKitProfile,
    ItemStatProfile,
    KitCatalog,
    compute_kit_item_compatibility,
    extract_champion_kit_features,
    extract_item_stat_features,
    load_kit_catalog,
)

__all__ = [
    'BuildPathObservation',
    'CHAMPION_KIT_FEATURE_NAMES',
    'COMPATIBILITY_FEATURE_NAMES',
    'ChampionKitProfile',
    'ChoiceContext',
    'ChoiceDecisionRecord',
    'HierarchicalChoiceEngine',
    'ITEM_STAT_FEATURE_NAMES',
    'ItemStatProfile',
    'JointKitEntityEncoder',
    'KitCatalog',
    'SurvivalAwareBuildPathEvaluator',
    'compare_build_paths',
    'compute_kit_item_compatibility',
    'evaluate_hidden_champion_transfer',
    'extract_champion_kit_features',
    'extract_item_stat_features',
    'first_differing_slot',
    'load_kit_catalog',
    'run_lead_bias_diagnostic',
    'run_random_item_placebo',
]
