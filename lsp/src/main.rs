mod editor_settings;
mod environment;
mod expr;
mod lab;
mod pp;
mod query;
mod semantics;
mod server;
mod source;

use rustc_hash::{FxHashMap as Map, FxHashSet as Set};
use serde_json::{Value as V, json};
use source::*;
use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

fn main() {
    server::run()
}

#[cfg(test)]
mod tests;
