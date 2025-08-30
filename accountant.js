const fs = require('fs');
const csv = require('csv-parser');
const createCsvWriter = require('csv-writer').createObjectCsvWriter;
const yaml = require('js-yaml');
const https = require('https');
const http = require('http');

class Accountant {
    constructor() {
        this.transactions = [];
        this.restart = process.argv.includes('-r');
        this.debug = process.argv.includes('-d');
        this.outputFile = 'stmt_classified.csv';
        
        // Parse IP argument
        const ipIndex = process.argv.indexOf('-ip');
        const customIP = ipIndex !== -1 && ipIndex + 1 < process.argv.length ? process.argv[ipIndex + 1] : null;
        
        // Parse batch size argument
        const batchIndex = process.argv.indexOf('-b');
        this.batchSize = batchIndex !== -1 && batchIndex + 1 < process.argv.length ? 
            parseInt(process.argv[batchIndex + 1]) : 1;
        
        // Local LLM configuration
        const defaultHost = customIP || '127.0.0.1';
        this.llmUrl = process.env.LLM_URL || `http://${defaultHost}:1234/v1/chat/completions`;
        this.llmModel = process.env.LLM_MODEL || 'local-model';
        
        // Transaction types, prompt config, and checkbook will be loaded on startup
        this.transactionTypes = [];
        this.promptConfig = {};
        this.checkbook = {};
        this.newChecks = new Map(); // Track new checks to add
    }

    async loadTransactionTypes() {
        try {
            const data = fs.readFileSync('transaction_types.yml', 'utf8');
            this.transactionTypes = yaml.load(data) || [];
            console.log(`Loaded ${this.transactionTypes.length} transaction type definitions`);
        } catch (error) {
            console.error('Error loading transaction_types.yml:', error.message);
            console.log('Using fallback categories without business logic');
            // Fallback to basic categories
            this.transactionTypes = [
                { "Classification": "Other", "Logic": "Miscellaneous transactions" }
            ];
        }
    }

    async loadPromptConfig() {
        try {
            const data = fs.readFileSync('prompt_config.yml', 'utf8');
            this.promptConfig = yaml.load(data) || {};
            console.log('Loaded prompt configuration');
        } catch (error) {
            console.error('Error loading prompt_config.yml:', error.message);
            console.log('Using default prompt configuration');
            // Fallback to basic configuration
            this.promptConfig = {
                prompt_template: `Classify this bank transaction: "{description}"

Available categories and their business logic:
{categories}

Based on the transaction description and the business logic above, choose the most appropriate category.

Answer with just the category name:`,
                llm_settings: {
                    temperature: 0.1,
                    max_tokens: 1000
                }
            };
        }
    }

    async loadCheckbook() {
        try {
            const data = fs.readFileSync('checkbook.yml', 'utf8');
            this.checkbook = yaml.load(data) || {};
            
            // Filter out comments and empty entries
            const validChecks = Object.entries(this.checkbook).filter(([key, value]) => 
                key && value && !key.startsWith('#')
            );
            this.checkbook = Object.fromEntries(validChecks);
            
            console.log(`Loaded ${Object.keys(this.checkbook).length} check entries`);
        } catch (error) {
            console.warn('checkbook.yml not found or invalid, will create new entries as needed');
            this.checkbook = {};
        }
    }

    async saveNewChecks() {
        if (this.newChecks.size === 0) return;
        
        try {
            // Read current checkbook file
            let currentData = '';
            try {
                currentData = fs.readFileSync('checkbook.yml', 'utf8');
            } catch (error) {
                // File doesn't exist, use template
                currentData = `# Checkbook Registry
# This file tracks check numbers and their descriptions for classification
# Format: Check number -> Description (used for LLM classification)
# Descriptions should be descriptive enough for accurate categorization

# Add new checks below as they are identified from BoA images:
`;
            }

            // Add new checks to the data structure
            const data = yaml.load(currentData) || {};
            for (const [checkNumber, description] of this.newChecks) {
                data[checkNumber] = description;
            }

            // Write back to file
            const yamlStr = yaml.dump(data, {
                lineWidth: -1,
                noRefs: true,
                quotingType: '"'
            });
            
            // Preserve header comments
            const header = currentData.split('\n').filter(line => line.startsWith('#')).join('\n') + '\n\n';
            fs.writeFileSync('checkbook.yml', header + yamlStr);
            
            console.log(`\n✅ Added ${this.newChecks.size} new check entries to checkbook.yml`);
            this.newChecks.clear();
        } catch (error) {
            console.error('Error updating checkbook.yml:', error.message);
        }
    }

    extractCheckNumber(description) {
        // Look for common check patterns in transaction descriptions
        const patterns = [
            /CHECK\s*#?(\d+)/i,
            /CHK\s*#?(\d+)/i,
            /CHECK\s+(\d+)/i,
            /\bCK\s*#?(\d+)/i,
            /#(\d+)\s*CHECK/i,
            /CHECK\s*\*(\d+)/i
        ];

        for (const pattern of patterns) {
            const match = description.match(pattern);
            if (match && match[1]) {
                return match[1];
            }
        }
        
        return null;
    }

    async callLocalLLM(prompt) {
        if (this.debug) {
            console.log('🔍 DEBUG - Prompt:', prompt);
        }

        const url = new URL(this.llmUrl);
        const isHttps = url.protocol === 'https:';
        const client = isHttps ? https : http;

        const llmSettings = this.promptConfig.llm_settings || { temperature: 0.1, max_tokens: 1000 };
        
        const requestData = JSON.stringify({
            model: this.llmModel,
            messages: [
                {
                    role: "user",
                    content: prompt
                }
            ],
            temperature: llmSettings.temperature,
            max_tokens: llmSettings.max_tokens
        });

        const options = {
            hostname: url.hostname,
            port: url.port || (isHttps ? 443 : 80),
            path: url.pathname,
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(requestData)
            }
        };

        return new Promise((resolve, reject) => {
            const req = client.request(options, (res) => {
                let data = '';
                res.on('data', (chunk) => data += chunk);
                res.on('end', () => {
                    try {
                        const response = JSON.parse(data);
                        const message = response.choices?.[0]?.message;
                        // Try content first, then reasoning field as fallback
                        const content = (message?.content?.trim() || message?.reasoning?.trim() || '');
                        
                        if (this.debug) {
                            const debugConfig = this.promptConfig.debug || {};
                            if (debugConfig.show_full_response) {
                                console.log('🤖 DEBUG - Full response:', JSON.stringify(response, null, 2));
                            }
                            console.log('🤖 DEBUG - Extracted content:', content);
                            if (debugConfig.show_reasoning && message?.reasoning) {
                                console.log('🧠 DEBUG - Reasoning:', message.reasoning);
                            }
                        }
                        
                        resolve(content);
                    } catch (error) {
                        reject(new Error(`Failed to parse LLM response: ${error.message}`));
                    }
                });
            });

            req.on('error', reject);
            req.write(requestData);
            req.end();
        });
    }

    async classifyVendorBatch(transactions, descriptionField) {
        // Pre-process transactions to handle checks
        const processedTransactions = [];
        const checkResults = [];
        
        for (let i = 0; i < transactions.length; i++) {
            const transaction = transactions[i];
            const originalDescription = transaction[descriptionField] || '';
            const checkNumber = this.extractCheckNumber(originalDescription);
            
            if (checkNumber) {
                if (this.checkbook[checkNumber]) {
                    // Use check description for classification
                    const checkDescription = this.checkbook[checkNumber];
                    console.log(`   📝 Using check #${checkNumber} description: "${checkDescription}"`);
                    processedTransactions.push({
                        ...transaction,
                        processedDescription: checkDescription,
                        isCheck: true,
                        checkNumber: checkNumber
                    });
                } else {
                    // New check detected
                    const placeholder = `Check #${checkNumber} - PLEASE UPDATE WITH DESCRIPTION FROM BOA IMAGE`;
                    this.newChecks.set(checkNumber, placeholder);
                    console.log(`   🆕 New check #${checkNumber} detected - added to checkbook.yml for configuration`);
                    processedTransactions.push({
                        ...transaction,
                        processedDescription: originalDescription,
                        isCheck: true,
                        checkNumber: checkNumber
                    });
                }
            } else {
                // Regular transaction
                processedTransactions.push({
                    ...transaction,
                    processedDescription: originalDescription,
                    isCheck: false
                });
            }
        }

        // Build categories with business logic for the prompt
        const categoriesWithLogic = this.transactionTypes.map(type => 
            `${type.Classification}: ${type.Logic}`
        ).join('\n');

        // Format transactions for batch processing using processed descriptions
        const transactionsText = processedTransactions.map((transaction, index) => 
            `${index + 1}. "${transaction.processedDescription}"`
        ).join('\n');

        // Use configurable batch prompt template
        const batchPromptTemplate = this.promptConfig.batch_prompt_template || 
            `Classify these bank transactions. For each transaction, choose the most appropriate category.\n\nAvailable categories and their business logic:\n{categories}\n\nTransactions to classify:\n{transactions}\n\nRespond with only the category names in order, one per line:`;
        
        let prompt = batchPromptTemplate
            .replace('{transactions}', transactionsText)
            .replace('{categories}', categoriesWithLogic);

        // Add any additional instructions if configured
        if (this.promptConfig.instructions && this.promptConfig.instructions.length > 0) {
            const instructions = this.promptConfig.instructions.map(instruction => `- ${instruction}`).join('\n');
            prompt += `\n\nAdditional instructions:\n${instructions}`;
        }
        
        try {
            const classification = await this.callLocalLLM(prompt);
            
            // Parse the multi-line response
            const classifications = classification.split('\n')
                .map(line => line.trim())
                .filter(line => line.length > 0);

            // Validate each response
            const validCategories = this.transactionTypes.map(type => type.Classification);
            const results = [];

            for (let i = 0; i < transactions.length; i++) {
                let categoryName = classifications[i] || 'Other';
                
                // Clean up the response (remove numbers, dots, etc.)
                categoryName = categoryName.replace(/^\d+\.?\s*/, '').trim();
                
                // Normalize response
                const normalizedResponse = categoryName.charAt(0).toUpperCase() + categoryName.slice(1).toLowerCase();
                
                if (validCategories.includes(normalizedResponse)) {
                    results.push(normalizedResponse);
                } else {
                    // Try to find a matching category
                    let found = false;
                    for (const category of validCategories) {
                        if (categoryName.toLowerCase().includes(category.toLowerCase())) {
                            results.push(category);
                            found = true;
                            break;
                        }
                    }
                    if (!found) {
                        results.push('Other');
                        if (this.debug) {
                            console.warn(`   ⚠️  Could not parse classification "${categoryName}" for transaction ${i + 1}, defaulting to Other`);
                        }
                    }
                }
            }

            return results;
        } catch (error) {
            console.warn(`   ⚠️  Batch LLM classification failed: ${error.message}`);
            // Return 'Other' for all transactions in the batch
            return transactions.map(() => 'Other');
        }
    }

    async readCSV() {
        return new Promise((resolve, reject) => {
            let rowCount = 0;
            const results = [];
            const lines = [];

            // First pass: read all lines to handle header skipping manually
            fs.createReadStream('stmt.csv', 'utf8')
                .on('data', (chunk) => {
                    lines.push(...chunk.split('\n'));
                })
                .on('end', () => {
                    // Skip first 6 lines, then use line 7 as headers
                    const headerLine = lines[6];
                    const dataLines = lines.slice(7).filter(line => line.trim());
                    
                    if (!headerLine) {
                        reject(new Error('No header line found at row 7'));
                        return;
                    }

                    console.log('Header line:', headerLine);
                    const headers = headerLine.split(',').map(h => h.trim().replace(/"/g, ''));
                    console.log('Parsed headers:', headers);

                    // Parse data lines manually
                    dataLines.forEach((line, index) => {
                        if (line.trim()) {
                            const values = this.parseCSVLine(line);
                            const record = {};
                            headers.forEach((header, i) => {
                                record[header] = values[i] || '';
                            });
                            results.push(record);
                        }
                    });

                    console.log(`Read ${results.length} transactions (skipped first 6 rows)`);
                    if (results.length > 0) {
                        console.log('First transaction keys:', Object.keys(results[0]));
                        console.log('Sample description field:', results[0][headers[1]] || 'NOT FOUND');
                    }
                    this.transactions = results;
                    resolve();
                })
                .on('error', reject);
        });
    }

    parseCSVLine(line) {
        const result = [];
        let current = '';
        let inQuotes = false;
        
        for (let i = 0; i < line.length; i++) {
            const char = line[i];
            
            if (char === '"') {
                inQuotes = !inQuotes;
            } else if (char === ',' && !inQuotes) {
                result.push(current.trim().replace(/"/g, ''));
                current = '';
            } else {
                current += char;
            }
        }
        
        result.push(current.trim().replace(/"/g, ''));
        return result;
    }

    async classifyVendor(description) {
        // Check if this is a check transaction
        const checkNumber = this.extractCheckNumber(description);
        if (checkNumber) {
            if (this.checkbook[checkNumber]) {
                // Use the check description for classification instead of the raw transaction
                const checkDescription = this.checkbook[checkNumber];
                console.log(`   📝 Using check #${checkNumber} description: "${checkDescription}"`);
                return await this.classifyTransactionDescription(checkDescription);
            } else {
                // New check detected - add placeholder for user to configure
                const placeholder = `Check #${checkNumber} - PLEASE UPDATE WITH DESCRIPTION FROM BOA IMAGE`;
                this.newChecks.set(checkNumber, placeholder);
                console.log(`   🆕 New check #${checkNumber} detected - added to checkbook.yml for configuration`);
                // For now, classify using the raw transaction description
                return await this.classifyTransactionDescription(description);
            }
        }

        // Regular transaction - classify normally
        return await this.classifyTransactionDescription(description);
    }

    async classifyTransactionDescription(description) {
        // Build categories with business logic for the prompt
        const categoriesWithLogic = this.transactionTypes.map(type => 
            `${type.Classification}: ${type.Logic}`
        ).join('\n');

        // Use configurable prompt template
        const promptTemplate = this.promptConfig.prompt_template || 
            `Classify this bank transaction: "{description}"\n\nAvailable categories and their business logic:\n{categories}\n\nBased on the transaction description and the business logic above, choose the most appropriate category.\n\nAnswer with just the category name:`;
        
        let prompt = promptTemplate
            .replace('{description}', description)
            .replace('{categories}', categoriesWithLogic);

        // Add any additional instructions if configured
        if (this.promptConfig.instructions && this.promptConfig.instructions.length > 0) {
            const instructions = this.promptConfig.instructions.map(instruction => `- ${instruction}`).join('\n');
            prompt += `\n\nAdditional instructions:\n${instructions}`;
        }
        
        try {
            const classification = await this.callLocalLLM(prompt);
            
            // Validate the response is one of our expected categories
            const validCategories = this.transactionTypes.map(type => type.Classification);
            const normalizedResponse = classification?.charAt(0).toUpperCase() + classification?.slice(1).toLowerCase();
            
            if (validCategories.includes(normalizedResponse)) {
                return normalizedResponse;
            }
            
            // If response contains a valid category, extract it
            for (const category of validCategories) {
                if (classification?.toLowerCase().includes(category.toLowerCase())) {
                    return category;
                }
            }
            
            // Default to Other if we can't parse the response
            return 'Other';
        } catch (error) {
            console.warn(`   ⚠️  LLM classification failed for "${description}": ${error.message}`);
            return 'Other';
        }
    }


    async loadExistingProgress() {
        if (this.restart) {
            console.log('Restart mode: clearing all existing classifications');
            // Blank out any existing classifications for true restart
            for (const transaction of this.transactions) {
                delete transaction.Classification;
            }
            return;
        }

        if (!fs.existsSync(this.outputFile)) {
            console.log('Starting fresh classification');
            return;
        }

        try {
            console.log('Loading existing progress...');
            const existingData = await this.readClassifiedCSV();
            
            // Mark transactions as classified if they already exist
            for (const transaction of this.transactions) {
                const existing = existingData.find(e => this.transactionsMatch(e, transaction));
                if (existing && existing.Classification) {
                    transaction.Classification = existing.Classification;
                }
            }
            
            const classified = this.transactions.filter(t => t.Classification).length;
            console.log(`Resuming: ${classified} already classified, ${this.transactions.length - classified} remaining`);
        } catch (error) {
            console.log('Could not load existing progress, starting fresh:', error.message);
        }
    }

    async readClassifiedCSV() {
        return new Promise((resolve, reject) => {
            const results = [];
            fs.createReadStream(this.outputFile)
                .pipe(csv())
                .on('data', (data) => results.push(data))
                .on('end', () => resolve(results))
                .on('error', reject);
        });
    }

    transactionsMatch(a, b) {
        // Simple matching strategy - could be enhanced based on your CSV structure
        const aDesc = (a.Description || a.DESC || Object.values(a)[1] || '').toString();
        const bDesc = (b.Description || b.DESC || Object.values(b)[1] || '').toString();
        const aAmount = (a.Amount || a.AMOUNT || Object.values(a)[2] || '').toString();
        const bAmount = (b.Amount || b.AMOUNT || Object.values(b)[2] || '').toString();
        
        return aDesc === bDesc && aAmount === bAmount;
    }

    async processTransactions() {
        console.log('Starting transaction classification...');
        
        if (this.transactions.length === 0) {
            console.log('No transactions to process');
            return;
        }

        await this.loadExistingProgress();

        // Try to find description field by various names
        const headers = Object.keys(this.transactions[0]);
        console.log('Available fields:', headers);
        
        const descriptionField = this.findDescriptionField(headers);
        console.log('Using description field:', descriptionField);
        
        // Filter unclassified transactions
        const unclassified = this.transactions.filter(t => !t.Classification);
        console.log(`Processing ${unclassified.length} unclassified transactions`);
        
        let processed = 0;
        const saveBatchSize = 50; // Save progress every 50 transactions
        
        if (this.batchSize > 1) {
            console.log(`Using batch processing: ${this.batchSize} transactions per batch`);
            
            // Process in batches
            for (let i = 0; i < unclassified.length; i += this.batchSize) {
                const batch = unclassified.slice(i, i + this.batchSize);
                const classifications = await this.classifyVendorBatch(batch, descriptionField);
                
                // Apply classifications to transactions
                for (let j = 0; j < batch.length; j++) {
                    batch[j].Classification = classifications[j];
                    processed++;
                    
                    const description = batch[j][descriptionField] || '';
                    console.log(`Processed ${processed}/${unclassified.length}: "${description.substring(0, 50)}" -> ${classifications[j]}`);
                }
                
                // Save progress every saveBatchSize transactions
                if (processed % saveBatchSize === 0 || processed === unclassified.length) {
                    await this.writeCSV();
                }
            }
        } else {
            console.log('Using single transaction processing');
            
            // Process one at a time (original behavior)
            for (let i = 0; i < unclassified.length; i++) {
                const transaction = unclassified[i];
                const description = transaction[descriptionField] || '';
                
                const classification = await this.classifyVendor(description);
                transaction.Classification = classification;
                
                processed++;
                
                // Log progress every transaction
                console.log(`Processed ${processed}/${unclassified.length}: "${description.substring(0, 50)}" -> ${classification}`);
                
                // Save progress every batch
                if (processed % saveBatchSize === 0 || processed === unclassified.length) {
                    await this.writeCSV();
                }
            }
        }
        
        console.log('\\nClassification complete!');
        await this.saveNewChecks();
    }

    findDescriptionField(headers) {
        // Common description field names (case insensitive)
        const possibleNames = ['Description', 'DESC', 'DESCRIPTION', 'Transaction Description', 'Details', 'DETAILS'];
        
        for (const name of possibleNames) {
            const match = headers.find(h => h.toLowerCase() === name.toLowerCase());
            if (match) return match;
        }
        
        // If no exact match, assume second column (index 1) is description
        if (headers.length > 1) {
            console.log(`No description field found, using column: ${headers[1]}`);
            return headers[1];
        }
        
        // Fallback to first column
        console.log(`Using first column as description: ${headers[0]}`);
        return headers[0];
    }

    async writeCSV() {
        if (this.transactions.length === 0) {
            console.error('No transactions to write');
            return;
        }

        const headers = Object.keys(this.transactions[0]);
        
        // Ensure Classification column exists
        if (!headers.includes('Classification')) {
            headers.push('Classification');
        }
        
        const csvWriter = createCsvWriter({
            path: this.outputFile,
            header: headers.map(header => ({ id: header, title: header }))
        });

        try {
            await csvWriter.writeRecords(this.transactions);
        } catch (error) {
            console.error('Error writing CSV:', error.message);
        }
    }

    async run() {
        try {
            console.log('Accountant starting...');
            console.log(`Mode: ${this.restart ? 'RESTART' : 'RESUME'} | Using GPT classification`);
            console.log(`LLM URL: ${this.llmUrl}`);
            console.log(`Batch size: ${this.batchSize} transaction${this.batchSize > 1 ? 's' : ''} per request`);
            if (this.debug) {
                console.log('🔍 Debug mode: ON');
            }
            
            await this.loadTransactionTypes();
            await this.loadPromptConfig();
            await this.loadCheckbook();
            await this.readCSV();
            await this.processTransactions();
            
            const classified = this.transactions.filter(t => t.Classification).length;
            const unmapped = this.transactions.filter(t => t.Classification === 'Other').length;
            
            console.log(`\n✅ Accountant finished successfully!`);
            console.log(`📊 Total transactions: ${this.transactions.length}`);
            console.log(`✅ Classified: ${classified}`);
            console.log(`❓ Other category: ${unmapped}`);
            console.log(`📁 Output: ${this.outputFile}`);
        } catch (error) {
            console.error('Accountant error:', error.message);
            process.exit(1);
        }
    }
}

const accountant = new Accountant();
accountant.run();