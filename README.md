# Accountant

A Node.js application that automatically classifies CSV transaction data using configurable vendor mapping patterns with smart resume functionality.

## Features

- **Vendor Pattern Matching**: Uses configurable YAML patterns to classify merchants
- **Auto-Mapping**: Automatically adds unmapped vendors to Other category with smart patterns
- **Smart Wildcard Generation**: Removes dates and numbers to prevent duplicates
- **Smart Resume**: Automatically resumes where it left off if interrupted
- **Incremental Saving**: Saves progress every 50 transactions
- **Flexible Field Detection**: Auto-detects description fields in CSV
- **Self-Learning**: Updates vendor_mapping.yml automatically as it finds new vendors
- **Command Line Options**: Restart from beginning with `-r` flag
- **Fast Processing**: No API calls needed, instant classification

## Prerequisites

- Node.js (v14 or higher)

## Setup

1. Install dependencies:
```bash
npm install
```

2. Place your transaction CSV file as `stmt.csv` in the project root

3. Customize the vendor mappings in `vendor_mapping.yml`

## Usage

### Normal Run (Resume Mode)
```bash
npm start
```

### Restart from Beginning
```bash
npm start -- -r
```

Or directly with node:
```bash
node index.js -r
```

## How It Works

1. **CSV Processing**: Skips first 6 rows, uses row 7 as headers
2. **Resume Logic**: Checks existing `stmt_classified.csv` for already classified transactions
3. **Smart Pattern Matching**: Matches transaction descriptions against vendor patterns in YAML
4. **Auto-Learning**: Automatically generates patterns for new vendors and adds to Other category
5. **Duplicate Prevention**: Uses smart wildcards to avoid duplicate patterns from dates/numbers
6. **Incremental Save**: Writes progress every 50 transactions and updates YAML file
7. **Smart Recovery**: Can resume from any interruption point

## Command Line Options

- `-r` or `--restart`: Start classification from the beginning, ignoring existing progress

## Configuration

Edit `vendor_mapping.yml` to customize vendor patterns and categories:

```yaml
Food:
  - "MCDONALD'S*"
  - "STARBUCKS*"
  - "*RESTAURANT*"

Groceries:
  - "WALMART*"
  - "TARGET*"
  - "*GROCERY*"
```

### Pattern Syntax
- `*` = wildcard (matches any characters)
- Patterns are case-insensitive
- Use exact matches or wildcards as needed

## File Structure

- `index.js` - Main application
- `package.json` - Dependencies and scripts  
- `vendor_mapping.yml` - Vendor classification patterns (configurable)
- `stmt.csv` - Input CSV file (you provide this)
- `stmt_classified.csv` - Output with classifications

## Automatic Learning

The app automatically handles new vendors by:

1. **Smart Pattern Generation**: Converts descriptions like "STARBUCKS STORE #1234 06/15/2024" into "STARBUCKS*"
2. **Duplicate Prevention**: Avoids creating multiple similar patterns 
3. **Auto-Classification**: Adds new patterns to the "Other" category automatically
4. **YAML Updates**: Saves new patterns to `vendor_mapping.yml` for future runs

### Example Auto-Learning Process

```
Original: "LOCAL COFFEE SHOP #456 12/25/2023"
Generated Pattern: "LOCAL COFFEE SHOP*"
📝 Auto-added pattern: "LOCAL COFFEE SHOP*" for "LOCAL COFFEE SHOP #456 12/25/2023"
✅ Added 1 new vendor patterns to vendor_mapping.yml
```

### Manual Recategorization

If you want to move auto-classified vendors from "Other" to a specific category:

1. Look in the "Other" section of `vendor_mapping.yml`
2. Cut and paste patterns to the appropriate category
3. The app will use the new categorization on the next run